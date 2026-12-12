# Open Room: anonymous live chat with a visitor log (Vercel + Supabase, free tiers)

- `/` is the chat room. Visitors type a name and join, with no account.
- `/admin` is the password-protected dashboard. It shows each visitor's IP, approximate location
  (city / region / country), OS, browser, device, timezone, language, screen size, referrer,
  arrival, chat-join and leave times, and time on site, plus the chat log with IPs, live counts and CSV export.
- It also shows: ISP / organization and ASN, a VPN-proxy and hosting flag (from IPinfo), viewport size,
  pixel ratio, colour depth, touch points, CPU cores, device memory, connection type / speed / round-trip time,
  light/dark and reduced-motion settings, landing URL, UTM source / medium / campaign, how long the tab was
  actually visible, and how many times the visitor switched away from it.

The visit is recorded as soon as the link opens, before the name is entered. Location comes from the
visitor's network (Vercel provides it), and every browser detail is one the page can read without a
permission prompt, so the browser never asks for permission. Values sent by the browser are type-checked and
range-checked on the server; anything invalid is dropped. Device memory and connection details are only
reported by Chromium browsers (Chrome, Edge, Samsung Internet), so they stay blank on Safari and Firefox.

## Setup (about 10 minutes, all free)

### 1. Supabase (database + live updates)
1. Create a free project at https://supabase.com. Pick the Mumbai region if most visitors are in India.
2. Click **Connect** at the top, choose **Transaction pooler** (port 6543), and copy the connection string.
   Replace `[YOUR-PASSWORD]` with your database password. This is your `DATABASE_URL`.
3. Go to **Project Settings → API Keys** and copy the **anon / publishable** key (`SUPABASE_ANON_KEY`)
   and the **Project URL** (`SUPABASE_URL`, like `https://abcd.supabase.co`).

You don't need to run any SQL. The app creates its tables, locks them down with Row Level Security,
and turns on live updates the first time someone opens it. (`schema.sql` is included if you'd rather run it yourself.)

### 2. Vercel (hosting)
1. Push this folder to a GitHub repo.
2. On https://vercel.com: **Add New → Project**, import the repo, and leave the framework as **Other**.
3. Under **Environment Variables** add:

   | Name | Value |
   |---|---|
   | `DATABASE_URL` | from step 1.2 |
   | `SUPABASE_URL` | from step 1.3 |
   | `SUPABASE_ANON_KEY` | from step 1.3 |
   | `ADMIN_USER` | your admin username |
   | `ADMIN_PASS` | a strong password |
   | `IPINFO_TOKEN` | optional: token from https://ipinfo.io for ISP / ASN / VPN lookups |
   | `CLARITY_PROJECT_ID` | optional: Microsoft Clarity project ID (Clarity → Settings → Setup) to add session replays and heatmaps to the chat page. Chat text is masked from recordings. The admin page never loads Clarity. |
   | `IPINFO_PLAN` | optional: `lite` (default, free: ISP + ASN only) or `core` / `plus` (paid: adds the VPN-proxy and hosting flags) |

   Without `IPINFO_TOKEN`, or if a lookup fails or takes over 1.5 s, the visit is still recorded and the ISP /
   VPN columns stay blank.

4. Click **Deploy**. Your link is `https://<project>.vercel.app`, and the admin page is `/admin`.

Admin login stays disabled until `ADMIN_USER` and `ADMIN_PASS` are set. To change them later, edit them under
Settings → Environment Variables, then redeploy.

## Is the browser key safe to expose?
Yes. The page uses it only to receive new chat messages and to show who's online. Row Level Security
blocks it from the visitor table, so IPs and locations are reachable only through the admin API.

## How leave time works
Each open page checks in every 25 seconds, and closing the tab sends a "left" signal.
If the signal never arrives (for example the phone loses network), the visitor counts as gone after 90 seconds,
and the last check-in becomes their leave time.

## Run on your own computer
    npm install
    # set the same variables as above (see .env.example), then:
    npm run dev        # http://localhost:3000  and  /admin
Location shows only on Vercel, because it comes from Vercel's network.

## Troubleshooting
- **Messages only show after a refresh**: in Supabase go to **Realtime → Settings** and make sure public
  channels are allowed (not "private channels only"). Then check that the `messages` table appears under
  Database → Publications → supabase_realtime.
- **"Server error"**: check `DATABASE_URL` (use the pooler string on port 6543, with your password filled in)
  and look at the Vercel function logs.
- **Free plan pauses**: Supabase pauses free projects after a stretch with no activity. Restore the project from the dashboard.

## Privacy
The join screen tells visitors what is logged, including that their IP address is sent to IPinfo.
If you add new kinds of data, update that notice too. India's DPDP Act 2023 (and GDPR for EU visitors) expects that
kind of notice for IP and location data, so keep it, and delete records you no longer need.
