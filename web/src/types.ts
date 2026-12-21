export type NoteStyle = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

export interface NoteTag {
  name: string;
  start: number;
  end: number;
}

export interface Note {
  id: string;
  user_id?: string;
  content: string;
  style: NoteStyle;
  tags: NoteTag[];
  modified_at: string;
  width: number;
  height: number;
  is_open: boolean;
  version: number;
  deleted_at?: string | null;
  created_at?: string;
  updated_at?: string;
}

export const STYLE_NAMES: Record<NoteStyle, string> = {
  1: "Yellow",
  2: "Pink",
  3: "Green",
  4: "Purple",
  5: "Blue",
  6: "Gray",
  7: "Charcoal",
  8: "Window",
};

export const STYLES: NoteStyle[] = [1, 2, 3, 4, 5, 6, 7, 8];

export function styleClass(style: NoteStyle): string {
  return (
    {
      1: "yellow",
      2: "pink",
      3: "green",
      4: "purple",
      5: "blue",
      6: "gray",
      7: "charcoal",
      8: "window",
    }[style] || "yellow"
  );
}

export function noteTitle(content: string): string {
  const first = (content || "").split("\n")[0].trim().slice(0, 60);
  return first || "Sticky Note";
}

export function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }
  return d.toLocaleDateString([], {
    month: "short",
    day: "numeric",
    year: d.getFullYear() !== now.getFullYear() ? "numeric" : undefined,
  });
}
