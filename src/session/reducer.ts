import { Schema } from "effect";
import {
  SessionStateSchema,
  TimelineEventSchema,
  type ArtifactId,
  type FailureSummary,
  type SessionState,
  type TimelineEvent,
} from "../domain.js";
import { errors } from "../domain.js";

export type Transition =
  | { tag: "browser.ready" }
  | {
      tag: "question.ready";
      turn: Extract<SessionState, { _tag: "questionReady" }>["turn"];
    }
  | {
      tag: "answer.queued";
      turn: Extract<SessionState, { _tag: "answering" }>["turn"];
    }
  | { tag: "answer.playbackEnded" }
  | { tag: "submission.observed"; completedTurns: number }
  | { tag: "session.finished"; reportId: ArtifactId }
  | { tag: "session.failed"; failure: FailureSummary };

export function reduce(
  state: SessionState,
  transition: Transition,
): SessionState {
  Schema.decodeUnknownSync(SessionStateSchema)(state);
  const valid = (next: unknown) =>
    Schema.decodeUnknownSync(SessionStateSchema)(next) as SessionState;
  if (state._tag === "finished" || state._tag === "failed")
    throw errors.closed();
  if (transition.tag === "session.failed")
    return valid({
      _tag: "failed",
      sessionId: state.sessionId,
      failure: transition.failure,
    });
  if (state._tag === "starting" && transition.tag === "browser.ready")
    return valid({
      _tag: "awaitingQuestion",
      sessionId: state.sessionId,
      nextTurn: 1,
      completedTurns: 0,
    });
  if (state._tag === "awaitingQuestion" && transition.tag === "question.ready")
    return valid({
      _tag: "questionReady",
      sessionId: state.sessionId,
      turn: transition.turn,
    });
  if (state._tag === "questionReady" && transition.tag === "answer.queued") {
    if (transition.turn.turnId !== state.turn.turnId)
      throw errors.correlation("answer does not belong to current turn");
    return valid({
      _tag: "answering",
      sessionId: state.sessionId,
      turn: transition.turn,
    });
  }
  if (state._tag === "answering" && transition.tag === "answer.playbackEnded")
    return valid({
      _tag: "awaitingResult",
      sessionId: state.sessionId,
      turn: state.turn,
    });
  if (
    state._tag === "awaitingResult" &&
    transition.tag === "submission.observed"
  ) {
    if (
      !Number.isSafeInteger(transition.completedTurns) ||
      transition.completedTurns < 1
    )
      throw errors.protocol("completed turn count must be a positive integer");
    const next = {
      _tag: "awaitingQuestion",
      sessionId: state.sessionId,
      nextTurn: transition.completedTurns + 1,
      completedTurns: transition.completedTurns,
    } as const;
    return valid(next);
  }
  if (
    state._tag === "awaitingQuestion" &&
    transition.tag === "session.finished" &&
    state.completedTurns > 0
  )
    return valid({
      _tag: "finished",
      sessionId: state.sessionId,
      reportId: transition.reportId,
    });
  throw errors.protocol(
    `invalid transition ${state._tag} -> ${transition.tag}`,
  );
}

export function assertTimeline(events: readonly TimelineEvent[]): void {
  for (let i = 0; i < events.length; i++) {
    Schema.decodeUnknownSync(TimelineEventSchema)(events[i]);
    if (events[i]?.sequence !== i + 1)
      throw errors.protocol("timeline sequence is not monotonic");
    if (
      i > 0 &&
      (events[i]?.timestampMs ?? 0) < (events[i - 1]?.timestampMs ?? 0)
    )
      throw errors.protocol("timeline timestamp is not monotonic");
  }
}
