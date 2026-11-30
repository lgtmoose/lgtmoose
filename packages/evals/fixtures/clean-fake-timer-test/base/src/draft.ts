export interface Draft {
  id: string;
  text: string;
}

export type SaveDraft = (draft: Draft) => void;
