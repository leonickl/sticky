-- Sticky Notes Supabase schema
-- Mirrors the desktop app's note model so notes can be synced and viewed on web/mobile.

create extension if not exists "pgcrypto";

create table if not exists public.notes (
  id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade default auth.uid(),
  content text not null default '',
  style integer not null default 1 check (style between 1 and 8),
  tags jsonb not null default '[]'::jsonb,
  modified_at timestamptz not null default now(),
  width integer not null default 300,
  height integer not null default 500,
  is_open boolean not null default false,
  version integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.notes is 'Sticky Notes data synced from the desktop app and editable from web/mobile.';
comment on column public.notes.style is '1=yellow,2=pink,3=green,4=purple,5=blue,6=gray,7=charcoal,8=window';
comment on column public.notes.tags is 'Array of {name,start,end} tag objects, matching the desktop app format.';

create index if not exists notes_user_id_idx on public.notes (user_id);
create index if not exists notes_modified_at_idx on public.notes (modified_at desc);

alter table public.notes enable row level security;

create policy "Users can view their own notes"
  on public.notes for select
  using (auth.uid() = user_id);

create policy "Users can insert their own notes"
  on public.notes for insert
  with check (auth.uid() = user_id);

create policy "Users can update their own notes"
  on public.notes for update
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create policy "Users can delete their own notes"
  on public.notes for delete
  using (auth.uid() = user_id);

-- API role privileges (RLS still enforces row ownership).
grant select, insert, update, delete on table public.notes to authenticated;
grant select on table public.notes to anon;

-- Keep updated_at fresh on row updates.
create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists set_notes_updated_at on public.notes;
create trigger set_notes_updated_at
before update on public.notes
for each row execute function public.set_updated_at();

-- Optional: enable realtime for live updates across devices.
alter publication supabase_realtime add table public.notes;
