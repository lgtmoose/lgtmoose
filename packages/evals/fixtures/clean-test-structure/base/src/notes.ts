export interface Note {
  id: number;
  title: string;
  archived: boolean;
}

/** Seeded on start, so a new install has something to show. */
const notes: Note[] = [{ id: 1, title: "Welcome", archived: false }];
let nextId = 2;

export function listNotes(): Note[] {
  return notes.filter((note) => !note.archived);
}

export function createNote(title: string): Note {
  const note = { id: nextId++, title, archived: false };
  notes.push(note);
  return note;
}

export function archiveNote(id: number): Note | undefined {
  const note = notes.find((candidate) => candidate.id === id);
  if (note !== undefined) note.archived = true;
  return note;
}
