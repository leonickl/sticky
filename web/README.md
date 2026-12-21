# Sticky Notes Web

A small responsive web app for viewing and editing your Sticky Notes via Supabase.
It works on desktop and mobile browsers.

## Setup

1. Create a Supabase project and run the SQL in [`../supabase/migrations/20241219000000_init.sql`](../supabase/migrations/20241219000000_init.sql).
2. Create an env file:

```sh
cp .env.example .env
```

3. Set:

- `VITE_SUPABASE_URL`
- `VITE_SUPABASE_PUBLISHABLE_KEY`

4. Install and run:

```sh
npm install
npm run dev
```

## Deploy

This is a static Vite app. Build with:

```sh
npm run build
```

Then deploy the `dist/` folder to any static host (Netlify, Vercel, Cloudflare Pages, Supabase hosting, etc.) and set the same env vars.
