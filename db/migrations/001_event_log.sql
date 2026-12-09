-- Append-only event log. Every state change in a run is an event;
-- current state is always derivable by replaying a run's events in seq order.
--
-- "if not exists" because databases created before the migration runner
-- already have these tables from the old db/init script.

create table if not exists runs (
    id         uuid primary key default gen_random_uuid(),
    goal       text not null,
    created_at timestamptz not null default now()
);

create table if not exists events (
    run_id  uuid   not null references runs (id),
    seq     bigint not null,
    type    text   not null,
    payload jsonb  not null default '{}',
    at      timestamptz not null default now(),
    primary key (run_id, seq)
);
