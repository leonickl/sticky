-- Soft-delete support for wastebasket
alter table public.notes
  add column if not exists deleted_at timestamptz null;

create index if not exists notes_deleted_at_idx on public.notes (deleted_at);

comment on column public.notes.deleted_at is 'When set, the note is in the wastebasket (soft-deleted).';
