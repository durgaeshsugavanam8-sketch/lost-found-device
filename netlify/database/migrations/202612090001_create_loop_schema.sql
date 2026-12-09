CREATE TABLE users (
    id text PRIMARY KEY CHECK (id ~ '^[a-f0-9]{32}$'),
    email text NOT NULL UNIQUE,
    display_name text NOT NULL,
    password_hash text NOT NULL,
    role text NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'desk')),
    created_at timestamptz NOT NULL
);

CREATE TABLE sessions (
    token_hash text PRIMARY KEY,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    csrf_token text NOT NULL,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL
);
CREATE INDEX sessions_user_idx ON sessions(user_id);

CREATE TABLE reports (
    id text PRIMARY KEY CHECK (id ~ '^[a-f0-9]{32}$'),
    owner_id text NOT NULL REFERENCES users(id),
    type text NOT NULL CHECK (type IN ('lost', 'found')),
    title text NOT NULL,
    category text NOT NULL,
    location text NOT NULL,
    occurred_at timestamptz NOT NULL,
    public_description text NOT NULL,
    verification_question text NOT NULL DEFAULT '',
    private_clue text NOT NULL DEFAULT '',
    color_json jsonb,
    image_key text,
    image_bytes bytea,
    status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
    created_at timestamptz NOT NULL
);
CREATE INDEX reports_open_idx ON reports(status, type, occurred_at DESC);
CREATE INDEX reports_owner_idx ON reports(owner_id, created_at DESC);

CREATE TABLE matches (
    id text PRIMARY KEY CHECK (id ~ '^[a-f0-9]{32}$'),
    lost_report_id text NOT NULL REFERENCES reports(id),
    found_report_id text NOT NULL REFERENCES reports(id),
    confidence integer NOT NULL CHECK (confidence BETWEEN 0 AND 100),
    signals_json jsonb NOT NULL,
    status text NOT NULL DEFAULT 'suggested' CHECK (status IN ('suggested', 'claim_submitted', 'verified', 'returned', 'dismissed', 'claim_closed')),
    question text NOT NULL,
    answer text,
    answer_alignment integer,
    claim_attempts integer NOT NULL DEFAULT 0,
    pickup_location text,
    reviewed_by text REFERENCES users(id),
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    UNIQUE(lost_report_id, found_report_id)
);
CREATE INDEX matches_lost_idx ON matches(lost_report_id, status);
CREATE INDEX matches_found_idx ON matches(found_report_id, status);

CREATE TABLE notifications (
    id text PRIMARY KEY CHECK (id ~ '^[a-f0-9]{32}$'),
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    message text NOT NULL,
    kind text NOT NULL DEFAULT 'update',
    read_at timestamptz,
    created_at timestamptz NOT NULL
);
CREATE INDEX notifications_user_idx ON notifications(user_id, created_at DESC);
