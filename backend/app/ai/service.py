"""AI features built on the approved context: resume suggestions, Why? clues, feedback."""
from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.orm import Session

from .. import provenance as P
from ..models import AISuggestion, Checkpoint, SuggestionEvidence, SuggestionFeedback, Task, UnfinishedThought, aware
from .context import Evidence
from .context import TYPE_LABELS, AIContext, build_context
from .provider import Proposal, call_with_fallback


def _store(db: Session, user_id: int, project_id: int, checkpoint_id: int | None, kind: str, prop: Proposal,
           ctx: AIContext, provider: str) -> AISuggestion:
    s = AISuggestion(user_id=user_id, project_id=project_id, checkpoint_id=checkpoint_id, kind=kind, text=prop.text,
                     provider=provider, context_incomplete=prop.context_incomplete)
    known = ctx.by_ref()
    for i, c in enumerate(prop.clues):
        e = known[c.ref]
        s.evidence.append(SuggestionEvidence(rank=i, evidence_type=e.type, evidence_ref=e.ref, label=e.label[:500],
                                             explanation=c.explanation, excerpt=e.text[:600], url=e.url, certainty=c.certainty))
    db.add(s)
    return s


def resume_suggestions(db: Session, user_id: int, project_id: int, checkpoint: Checkpoint | None,
                       regenerate: bool = False) -> tuple[AISuggestion, AISuggestion]:
    q = select(AISuggestion).where(AISuggestion.user_id == user_id, AISuggestion.project_id == project_id,
                                   AISuggestion.kind.in_(["context_guess", "next_step"]))
    q = q.where(AISuggestion.checkpoint_id == (checkpoint.id if checkpoint else None)) if checkpoint else q.where(AISuggestion.checkpoint_id.is_(None))
    existing: dict[str, AISuggestion] = {}
    for sug in db.scalars(q.order_by(AISuggestion.id.desc())):
        # A rejected AI text is never reused, unless the user replaced it with their own step.
        if sug.kind not in existing and (sug.status != "rejected" or sug.user_text):
            existing[sug.kind] = sug
    if not regenerate and "context_guess" in existing and "next_step" in existing:
        return existing["context_guess"], existing["next_step"]
    ctx = build_context(db, user_id, project_id, checkpoint)
    proposal, provider = call_with_fallback("resume", ctx)
    cid = checkpoint.id if checkpoint else None
    guess = existing.get("context_guess") if not regenerate else None
    guess = guess or _store(db, user_id, project_id, cid, "context_guess", proposal.context_guess, ctx, provider)
    step = _store(db, user_id, project_id, cid, "next_step", proposal.next_step, ctx, provider)
    db.commit()
    return guess, step


EXPLAIN_KIND = "thought_explanation"
CERTAINTY_LABEL = {"high": "Strong link", "medium": "Possible link", "low": "Weak link"}


def _explanation_of(db: Session, user_id: int, thought_id: int) -> AISuggestion | None:
    q = (select(AISuggestion).join(SuggestionEvidence)
         .where(AISuggestion.user_id == user_id, AISuggestion.kind == EXPLAIN_KIND,
                SuggestionEvidence.evidence_type == "about", SuggestionEvidence.evidence_ref == f"thought:{thought_id}")
         .order_by(AISuggestion.id.desc()))
    return db.scalars(q).first()


def explain_thought(db: Session, user_id: int, t: UnfinishedThought, regenerate: bool = False) -> AISuggestion:
    """An elaborated, evidence-linked reconstruction of one unfinished thought (an AI Guess the user can correct)."""
    existing = _explanation_of(db, user_id, t.id)
    fresh = existing and aware(existing.created_at) >= aware(t.updated_at)
    if existing and not regenerate and fresh and (existing.status != "rejected" or existing.user_text):
        return existing
    checkpoint = db.get(Checkpoint, t.checkpoint_id) if t.checkpoint_id else None
    ctx = build_context(db, user_id, t.project_id, checkpoint)
    ref = f"thought:{t.id}"
    if not ctx.position_text and t.position:
        ctx.position_text = (t.position or {}).get("paragraph_text", "") or ""
    thought = {"thinking": t.thinking, "missing": t.missing, "next_plan": t.next_plan}
    if ref not in ctx.by_ref():  # a completed or unticked thought is still the subject the user asked about
        ctx.evidence.insert(0, Evidence(ref, "thought", "Your unfinished thought",
                                        " | ".join(f"{k}: {v}" for k, v in thought.items() if v)))
    exp, provider = call_with_fallback("explain_thought", ctx, thought, ref)
    s = AISuggestion(user_id=user_id, project_id=t.project_id, checkpoint_id=t.checkpoint_id, kind=EXPLAIN_KIND,
                     text=exp.summary, provider=provider, context_incomplete=exp.context_incomplete)
    s.evidence.append(SuggestionEvidence(rank=-3, evidence_type="about", evidence_ref=ref, label="Unfinished thought",
                                         explanation="", excerpt=(t.thinking or t.next_plan or t.missing)[:600]))
    s.evidence.append(SuggestionEvidence(rank=-2, evidence_type="gaps", evidence_ref=ref, label="Still missing",
                                         explanation="\n".join(exp.gaps)))
    s.evidence.append(SuggestionEvidence(rank=-1, evidence_type="next", evidence_ref=ref, label="Suggested next step",
                                         explanation=exp.next_step))
    known = ctx.by_ref()
    for i, p in enumerate(exp.points):
        e = known[p.refs[0]]
        s.evidence.append(SuggestionEvidence(rank=i, evidence_type=e.type, evidence_ref=e.ref, label=e.label[:500],
                                             explanation=p.text, excerpt=e.text[:600], url=e.url, certainty=p.certainty))
    db.add(s)
    db.commit()
    return s


def serialize(s: AISuggestion) -> dict:
    """A suggestion with its provenance. Rejected guesses are never shown as verified."""
    if s.user_text or s.status == "accepted":
        prov = P.USER_CONFIRMED
    else:
        prov = P.AI_GUESS if s.kind in ("context_guess", "position_guess", EXPLAIN_KIND) else P.AI_SUGGESTION
    rows = [e for e in s.evidence if e.rank >= 0]
    extra = {}
    if s.kind == EXPLAIN_KIND:
        meta = {e.evidence_type: e for e in s.evidence if e.rank < 0}
        rejected = s.status == "rejected"
        extra["explanation"] = None if rejected else {
            "thought_id": int(meta["about"].evidence_ref.split(":")[1]) if "about" in meta else None,
            "summary": s.text,
            "points": [{"text": e.explanation, "certainty": e.certainty, "certainty_label": CERTAINTY_LABEL.get(e.certainty, ""),
                        "evidence": {"ref": e.evidence_ref, "type": e.evidence_type,
                                     "type_label": TYPE_LABELS.get(e.evidence_type, e.evidence_type),
                                     "label": e.label, "url": e.url, "excerpt": e.excerpt}} for e in rows],
            "gaps": [g for g in (meta["gaps"].explanation.split("\n") if "gaps" in meta else []) if g],
            "next_step": meta["next"].explanation if "next" in meta else "",
        }
        rows = rows[:3]  # Why? shows the three strongest links
    clues = [{"rank": e.rank + 1, "type": e.evidence_type, "type_label": TYPE_LABELS.get(e.evidence_type, e.evidence_type),
              "ref": e.evidence_ref, "label": e.label, "explanation": e.explanation, "excerpt": e.excerpt, "url": e.url,
              "certainty": e.certainty} for e in rows]
    return {
        "id": s.id, "kind": s.kind, "checkpoint_id": s.checkpoint_id, "status": s.status,
        "ai_text": None if s.status == "rejected" else s.text,  # rejected guesses are not shown as information
        "user_text": s.user_text,
        "display_text": s.user_text or (None if s.status == "rejected" else s.text),
        "provider": s.provider, "provider_label": "Placeholder AI (no API key)" if s.provider == "placeholder" else "OpenAI",
        "context_incomplete": s.context_incomplete,
        "clue_count": len(clues), "clue_heading": f"Based on {len(clues)} clue{'s' if len(clues) != 1 else ''}",
        "clues": clues,
        **extra,
        **P.item(prov),
        "created_at": aware(s.created_at).isoformat(),
    }


def give_feedback(db: Session, user_id: int, s: AISuggestion, verdict: str, correction: str, make_task: bool) -> AISuggestion:
    """Accept / Partly / Reject. A correction becomes the user's own, User Confirmed step."""
    correction = (correction or "").strip()
    if verdict == "partly" and not correction:
        raise ValueError("Please say what is needed instead.")
    db.add(SuggestionFeedback(user_id=user_id, suggestion_id=s.id, verdict=verdict, correction=correction))
    s.status = {"accept": "accepted", "partly": "partly", "reject": "rejected"}[verdict]
    s.user_text = correction or None
    if make_task and s.kind == "next_step":
        title = s.user_text or (s.text if verdict == "accept" else None)
        if title:
            db.add(Task(user_id=user_id, project_id=s.project_id, checkpoint_id=s.checkpoint_id, suggestion_id=s.id,
                        title=title, origin="user_confirmed" if s.user_text else "ai_suggestion"))
    db.commit()
    return s


def future_self_question(db: Session, user_id: int, project_id: int, checkpoint: Checkpoint | None, thought: dict | None,
                         position_text: str = "") -> tuple[str, str]:
    ctx = build_context(db, user_id, project_id, checkpoint)
    if position_text and not ctx.position_text:
        ctx.position_text = position_text
    return call_with_fallback("future_self_question", ctx, thought)


def research_connections(db: Session, user_id: int, project_id: int) -> dict:
    ctx = build_context(db, user_id, project_id)
    conns, provider = call_with_fallback("connections", ctx)
    known = ctx.by_ref()
    for c in conns:
        c["evidence"] = [{"ref": r, "type": known[r].type, "type_label": TYPE_LABELS[known[r].type], "label": known[r].label,
                          "url": known[r].url, "excerpt": known[r].text[:300]} for r in c["refs"] if r in known]
        c.update(P.item(P.AI_SUGGESTION))
    return {"provider": provider, "connections": conns, "evidence_considered": len(ctx.evidence)}
