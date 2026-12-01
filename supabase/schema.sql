-- Esquema de coleta e análise do Cadê o Circular (Supabase / Postgres 17).
-- Já aplicado no projeto; mantido aqui para referência e para recriar o banco.
--
-- Fluxo:
--   worker (a cada 20s) ──► bus_positions (cru, 7 dias)
--   worker (previsões)  ──► predictions   (cru, 7 dias)
--   pg_cron 5/5 min: detect_passages()     ──► stop_passages     (60 dias)
--                    process_predictions() ──► prediction_errors (60 dias)
--   pg_cron diário:  cleanup_old_data(); refresh_stats()
--                    ──► headway_stats, segment_stats, prediction_error_stats (permanentes)

create extension if not exists postgis with schema extensions;
create extension if not exists pg_cron;

-- Referência (sincronizada pelo worker a partir de src/stopsData.js)
create table public.stops (
  stop_id text primary key,
  name text,
  lat double precision not null,
  lng double precision not null,
  geog extensions.geography(point, 4326)
    generated always as (extensions.st_setsrid(extensions.st_makepoint(lng, lat), 4326)::extensions.geography) stored
);
create index stops_geog_idx on public.stops using gist (geog);

create table public.line_stops (
  line_code text not null,
  stop_id text not null references public.stops(stop_id),
  primary key (line_code, stop_id)
);

-- Cru (7 dias)
create table public.bus_positions (
  prefix text not null,
  ts timestamptz not null,           -- horário da leitura de GPS (campo ta da SPTrans)
  line_code text not null,
  sentido smallint,
  lat double precision not null,
  lng double precision not null,
  primary key (prefix, ts)
);
create index bus_positions_ts_idx on public.bus_positions (ts);

create table public.predictions (
  id bigint generated always as identity primary key,
  queried_at timestamptz not null default now(),
  stop_id text not null,
  line_code text not null,
  prefix text,
  predicted_at timestamptz not null,
  processed boolean not null default false
);
create index predictions_pending_idx on public.predictions (queried_at) where not processed;

-- Derivados (60 dias)
create table public.stop_passages (
  prefix text not null,
  stop_id text not null,
  passed_at timestamptz not null,
  line_code text not null,
  sentido smallint,
  primary key (prefix, stop_id, passed_at)
);
create index stop_passages_time_idx on public.stop_passages (passed_at);
create index stop_passages_stop_idx on public.stop_passages (stop_id, line_code, passed_at);

create table public.prediction_errors (
  queried_at timestamptz not null,
  stop_id text not null,
  line_code text not null,
  horizon_min real not null,         -- antecedência da previsão
  error_min real not null            -- real − previsto (> 0: chegou depois)
);
create index prediction_errors_time_idx on public.prediction_errors (queried_at);

-- Resumos (permanentes, recalculados diariamente com os últimos 60 dias)
create table public.headway_stats (
  stop_id text not null,
  line_code text not null,
  day_type text not null,            -- 'util' | 'sabado' | 'domingo'
  hour smallint not null,            -- hora local (São Paulo)
  samples integer not null,
  avg_headway_min real,
  p50_headway_min real,
  p90_headway_min real,
  bunching_ratio real,               -- fração de intervalos < 2 min (ônibus encavalados)
  updated_at timestamptz not null default now(),
  primary key (stop_id, line_code, day_type, hour)
);

create table public.segment_stats (
  line_code text not null,
  from_stop text not null,
  to_stop text not null,
  day_type text not null,
  hour smallint not null,
  samples integer not null,
  avg_sec real,
  p50_sec real,
  p90_sec real,
  updated_at timestamptz not null default now(),
  primary key (line_code, from_stop, to_stop, day_type, hour)
);

create table public.prediction_error_stats (
  line_code text not null,
  day_type text not null,
  hour smallint not null,
  horizon_bucket text not null,      -- '0-5' | '5-10' | '10-20' | '20+'
  samples integer not null,
  mean_error_min real,
  p50_abs_error_min real,
  p90_abs_error_min real,
  updated_at timestamptz not null default now(),
  primary key (line_code, day_type, hour, horizon_bucket)
);

create table public.etl_state (
  key text primary key,
  value timestamptz not null
);
insert into public.etl_state values ('passages_until', now());

-- Nada é público: RLS ligado sem políticas (a chave secreta do worker ignora RLS)
alter table public.stops enable row level security;
alter table public.line_stops enable row level security;
alter table public.bus_positions enable row level security;
alter table public.predictions enable row level security;
alter table public.stop_passages enable row level security;
alter table public.prediction_errors enable row level security;
alter table public.headway_stats enable row level security;
alter table public.segment_stats enable row level security;
alter table public.prediction_error_stats enable row level security;
alter table public.etl_state enable row level security;

create or replace function public.day_type(t timestamptz) returns text
language sql immutable set search_path = '' as $$
  select case extract(isodow from t at time zone 'America/Sao_Paulo')
    when 6 then 'sabado' when 7 then 'domingo' else 'util' end
$$;

-- Passagem de cada ônibus pelas paradas da linha: liga posições consecutivas
-- num segmento; se ele passa a até 30 m da parada, interpola o horário.
create or replace function public.detect_passages() returns integer
language plpgsql security definer set search_path = '' as $$
declare
  v_from timestamptz;
  v_to timestamptz := now() - interval '2 minutes';
  n integer;
begin
  select value into v_from from public.etl_state where key = 'passages_until' for update;
  if v_to <= v_from then return 0; end if;

  with pos as (
    select prefix, line_code, sentido, ts, lat, lng,
           lag(ts) over w as pts, lag(lat) over w as plat, lag(lng) over w as plng
    from public.bus_positions
    where ts > v_from - interval '10 minutes' and ts <= v_to
    window w as (partition by prefix order by ts)
  ), seg as (
    select prefix, line_code, sentido, pts, ts,
           extensions.st_makeline(
             extensions.st_setsrid(extensions.st_makepoint(plng, plat), 4326),
             extensions.st_setsrid(extensions.st_makepoint(lng, lat), 4326)) as g
    from pos
    where pts is not null and ts > v_from
      and ts - pts < interval '3 minutes'
  ), cand as (
    select s.prefix, s.line_code, s.sentido, st.stop_id,
           s.pts + (s.ts - s.pts) * extensions.st_linelocatepoint(s.g, st.geog::extensions.geometry) as passed_at,
           extensions.st_distance(s.g::extensions.geography, st.geog) as dist
    from seg s
    join public.line_stops ls on ls.line_code = s.line_code
    join public.stops st on st.stop_id = ls.stop_id
    where extensions.st_dwithin(s.g::extensions.geography, st.geog, 30)
  ), flagged as (
    select *, case when passed_at - lag(passed_at) over (partition by prefix, stop_id order by passed_at)
                        <= interval '5 minutes' then 0 else 1 end as new_cluster
    from cand
  ), clustered as (
    select *, sum(new_cluster) over (partition by prefix, stop_id order by passed_at) as cluster
    from flagged
  ), best as (
    select distinct on (prefix, stop_id, cluster) prefix, stop_id, passed_at, line_code, sentido
    from clustered
    order by prefix, stop_id, cluster,
             (dist > 10), case when dist <= 10 then extract(epoch from passed_at) else dist end
  )
  insert into public.stop_passages (prefix, stop_id, passed_at, line_code, sentido)
  select b.prefix, b.stop_id, b.passed_at, b.line_code, b.sentido
  from best b
  where not exists (
    select 1 from public.stop_passages p
    where p.prefix = b.prefix and p.stop_id = b.stop_id
      and p.passed_at between b.passed_at - interval '5 minutes' and b.passed_at + interval '5 minutes')
  on conflict do nothing;
  get diagnostics n = row_count;

  update public.etl_state set value = v_to where key = 'passages_until';
  return n;
end $$;

-- Compara cada previsão com a passagem real do mesmo ônibus pela parada
create or replace function public.process_predictions() returns integer
language plpgsql security definer set search_path = '' as $$
declare
  v_until timestamptz;
  n integer;
begin
  select value into v_until from public.etl_state where key = 'passages_until';

  with p as (
    select * from public.predictions
    where not processed and predicted_at + interval '30 minutes' < v_until
    for update skip locked
  ), m as (
    select p.id, p.queried_at, p.stop_id, p.line_code, p.predicted_at,
           (select min(sp.passed_at) from public.stop_passages sp
             where sp.prefix = p.prefix and sp.stop_id = p.stop_id
               and sp.passed_at between greatest(p.queried_at - interval '2 minutes', p.predicted_at - interval '30 minutes')
                                    and p.predicted_at + interval '30 minutes') as actual
    from p where p.prefix is not null
  ), ins as (
    insert into public.prediction_errors (queried_at, stop_id, line_code, horizon_min, error_min)
    select queried_at, stop_id, line_code,
           extract(epoch from predicted_at - queried_at) / 60,
           extract(epoch from actual - predicted_at) / 60
    from m where actual is not null
  )
  update public.predictions set processed = true where id in (select id from p);
  get diagnostics n = row_count;
  return n;
end $$;

create or replace function public.refresh_stats() returns void
language plpgsql security definer set search_path = '' as $$
begin
  delete from public.headway_stats;
  insert into public.headway_stats (stop_id, line_code, day_type, hour, samples,
         avg_headway_min, p50_headway_min, p90_headway_min, bunching_ratio)
  select stop_id, line_code, public.day_type(passed_at),
         extract(hour from passed_at at time zone 'America/Sao_Paulo')::smallint,
         count(*), avg(h),
         percentile_cont(0.5) within group (order by h), percentile_cont(0.9) within group (order by h),
         avg((h < 2)::int)
  from (
    select stop_id, line_code, passed_at,
           extract(epoch from passed_at - lag(passed_at) over (partition by stop_id, line_code order by passed_at)) / 60 as h
    from public.stop_passages
    where passed_at > now() - interval '60 days'
  ) x
  where h > 0 and h <= 120
  group by 1, 2, 3, 4;

  delete from public.segment_stats;
  insert into public.segment_stats (line_code, from_stop, to_stop, day_type, hour, samples, avg_sec, p50_sec, p90_sec)
  select line_code, from_stop, stop_id, public.day_type(prev_at),
         extract(hour from prev_at at time zone 'America/Sao_Paulo')::smallint,
         count(*), avg(sec), percentile_cont(0.5) within group (order by sec), percentile_cont(0.9) within group (order by sec)
  from (
    select line_code, stop_id, passed_at,
           lag(stop_id) over w as from_stop, lag(passed_at) over w as prev_at, lag(line_code) over w as prev_line,
           extract(epoch from passed_at - lag(passed_at) over w) as sec
    from public.stop_passages
    where passed_at > now() - interval '60 days'
    window w as (partition by prefix order by passed_at)
  ) x
  where from_stop is not null and from_stop <> stop_id and prev_line = line_code
    and sec > 0 and sec <= 900
  group by 1, 2, 3, 4, 5;

  delete from public.prediction_error_stats;
  insert into public.prediction_error_stats (line_code, day_type, hour, horizon_bucket, samples,
         mean_error_min, p50_abs_error_min, p90_abs_error_min)
  select line_code, public.day_type(queried_at),
         extract(hour from queried_at at time zone 'America/Sao_Paulo')::smallint,
         case when horizon_min < 5 then '0-5' when horizon_min < 10 then '5-10'
              when horizon_min < 20 then '10-20' else '20+' end,
         count(*), avg(error_min),
         percentile_cont(0.5) within group (order by abs(error_min)),
         percentile_cont(0.9) within group (order by abs(error_min))
  from public.prediction_errors
  where queried_at > now() - interval '60 days'
  group by 1, 2, 3, 4;
end $$;

create or replace function public.cleanup_old_data() returns void
language plpgsql security definer set search_path = '' as $$
begin
  delete from public.bus_positions where ts < now() - interval '7 days';
  delete from public.predictions where queried_at < now() - interval '7 days';
  delete from public.stop_passages where passed_at < now() - interval '60 days';
  delete from public.prediction_errors where queried_at < now() - interval '60 days';
end $$;

revoke execute on function public.detect_passages(), public.process_predictions(),
  public.refresh_stats(), public.cleanup_old_data() from public, anon, authenticated;

select cron.schedule('detect-passages', '*/5 * * * *',
  'select public.detect_passages(); select public.process_predictions();');
select cron.schedule('refresh-stats', '17 6 * * *',   -- 03:17 em São Paulo
  'select public.cleanup_old_data(); select public.refresh_stats();');
