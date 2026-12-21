# Supabase backend for Sticky Notes

This folder contains the Supabase schema used by:

- the **web app** in [`../web`](../web) (view/edit notes online and on mobile)
- the **desktop sync** module in the GNOME app (`src/sync.ts`)

## 1) Create a Supabase project

1. Create a project at https://supabase.com/dashboard
2. In the SQL Editor, run the migration:
   - [`migrations/20241219000000_init.sql`](./migrations/20241219000000_init.sql)

This creates a `public.notes` table with Row Level Security (RLS) so each user can only access their own notes.

For **live updates** in the web app, also enable Realtime for the `notes` table in Supabase (Database → Publications / Replication) or run:

```sql
alter publication supabase_realtime add table public.notes;
```

## 2) Get your API credentials

From your Supabase project's **Connect** dialog (or API settings):

- **Project URL** (e.g. `https://xxxx.supabase.co`)
- **Publishable key** (`sb_publishable_...`) — safe for the web/desktop client with RLS enabled

> This project uses the Supabase publishable key (`sb_publishable_...`).

## 3) Configure the web app

```sh
cd web
cp .env.example .env
# set VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY
npm install
npm run dev
```

Then open the local URL (or deploy the `web/` app to any static host).

## 4) Configure desktop sync (GNOME app)

Create a config file:

```sh
mkdir -p ~/.config/com.vixalien.sticky
cat > ~/.config/com.vixalien.sticky/supabase.json << 'JSON'
{
  "url": "https://YOUR_PROJECT.supabase.co",
  "publishableKey": "YOUR_SUPABASE_PUBLISHABLE_KEY",
  "email": "you@example.com",
  "password": "your-password"
}
JSON
```

Then use **Sync Now** from the app menu (or the `app.sync` action). The desktop app will:

- sign in with the configured email/password
- push local notes to Supabase (upsert)
- pull remote notes and merge them locally (newer `modified_at` wins)
- store the session token locally for reuse
- keep syncing live (periodic background sync + sync after local changes) while the app is running

> Notes are stored per-user. Create the same user in Supabase Auth (Authentication → Users) or sign up from the web app first.

## Conflict resolution

If the same note is edited on two devices before syncing, the desktop sync keeps both versions in the note content using git-style conflict markers:

```text
<<<<<<< local (desktop)
...your local version...
=======
...remote version...
>>>>>>> remote (supabase)
```

Open the note, resolve the conflict manually, and the resolved content will sync back.

## Data model

The Supabase `notes` table maps to the desktop note format:

| Desktop (`src/util.ts`) | Supabase column | Notes |
|---|---|---|
| `uuid` | `id` | UUID primary key |
| `content` | `content` | Full note text |
| `style` | `style` | 1=yellow,2=pink,3=green,4=purple,5=blue,6=gray,7=charcoal,8=window |
| `tags` | `tags` | JSONB array of `{name,start,end}` |
| `modified` | `modified_at` | ISO timestamp, used for conflict resolution |
| `width` / `height` | `width` / `height` | Window size |
| `open` | `is_open` | Whether the note is open on desktop |
| `v` | `version` | Format version (currently 1) |

## Security notes

- RLS is enabled; the anon key is intended for client use.
- For production, consider enabling email confirmation and stronger password policies in Supabase Auth.
- Do not commit real credentials. The desktop config lives in your local home directory.
