export type AskState = "open" | "answered" | "cancelled" | "expired";
export type AskKind = "question" | "approval";
export type AskSelection = "single" | "multiple";
export type AskOptionStyle = "default" | "primary" | "destructive";

export type AskOption = {
  id: string;
  label: string;
  description?: string;
  style: AskOptionStyle;
};

export type AskAnswer = {
  options: string[];
  text?: string;
};

export type AskSnapshot = {
  v: 1;
  seq: number;
  state: AskState;
  kind: AskKind;
  title?: string;
  prompt: string;
  details?: string;
  selection: AskSelection;
  options: AskOption[];
  allowFreeText: boolean;
  answer?: AskAnswer;
};

export interface AskActionAnswer {
  action: "answer";
  options: string[];
  text?: string;
}

export interface AskActionDismiss {
  action: "dismiss";
}

export type AskAction = AskActionAnswer | AskActionDismiss;

export function sanitizeText(
  value: unknown,
  opts: { maxCodePoints: number; multiline?: boolean },
): string | null;

export function validateSnapshot(payload: unknown): AskSnapshot | null;

export function validateAction(
  payload: unknown,
  snapshot: AskSnapshot | null,
): AskAction | null;

export function reduceAskUpdates(updates: unknown): {
  snapshot: AskSnapshot | null;
  pendingAction: AskAction | null;
};
