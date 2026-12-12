-- Optional: the app runs this automatically on first use.
-- Paste into Supabase → SQL Editor if you prefer to set it up yourself.
create table if not exists visits (
          id uuid primary key,
          ip text, country text, region text, city text,
          lat double precision, lon double precision,
          os text, browser text, device text, user_agent text,
          language text, timezone text, screen text, referrer text,
          name text,
          entered_at timestamptz not null default now(),
          joined_at timestamptz,
          last_seen timestamptz not null default now(),
          left_at timestamptz,
          last_msg_at timestamptz
        );
        create index if not exists visits_entered_idx on visits (entered_at desc);

        -- Added later: extra visitor details. "add column if not exists" keeps existing rows intact.
        alter table visits
          add column if not exists viewport text,
          add column if not exists pixel_ratio real,
          add column if not exists color_depth smallint,
          add column if not exists touch_points smallint,
          add column if not exists cpu_cores smallint,
          add column if not exists device_memory real,
          add column if not exists conn_type text,
          add column if not exists downlink real,
          add column if not exists rtt integer,
          add column if not exists color_scheme text,
          add column if not exists reduced_motion boolean,
          add column if not exists landing_url text,
          add column if not exists utm_source text,
          add column if not exists utm_medium text,
          add column if not exists utm_campaign text,
          add column if not exists visible_secs integer,
          add column if not exists away_count integer,
          add column if not exists isp text,
          add column if not exists asn text,
          add column if not exists ip_anonymous boolean,
          add column if not exists ip_hosting boolean;

        create table if not exists messages (
          id bigserial primary key,
          name text not null,
          text text not null,
          sent_at timestamptz not null default now()
        );

        create table if not exists message_authors (
          message_id bigint primary key references messages(id) on delete cascade,
          visit_id uuid references visits(id) on delete set null
        );

        create table if not exists login_attempts (
          ip text not null,
          at timestamptz not null default now()
        );

        -- Row Level Security: the public (browser) key can read chat messages only.
        -- Visitor data is reachable only through this server, never from the browser.
        alter table visits enable row level security;
        alter table messages enable row level security;
        alter table message_authors enable row level security;
        alter table login_attempts enable row level security;

        do $$ begin
          if exists (select 1 from pg_roles where rolname = 'anon') then
            grant select on messages to anon;
            if not exists (select 1 from pg_policies where tablename = 'messages' and policyname = 'public read') then
              create policy "public read" on messages for select to anon, authenticated using (true);
            end if;
          end if;
          if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
             and not exists (select 1 from pg_publication_tables
                             where pubname = 'supabase_realtime' and tablename = 'messages') then
            alter publication supabase_realtime add table messages;
          end if;
        end $$;
