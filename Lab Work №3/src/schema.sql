CREATE TABLE tournaments (
    id uuid PRIMARY KEY,
    name text NOT NULL
);

CREATE TABLE categories (
    id uuid PRIMARY KEY,
    tournament_id uuid NOT NULL REFERENCES tournaments(id),
    name text NOT NULL,
    version integer NOT NULL DEFAULT 1 CHECK (version > 0),
    roster_version integer NOT NULL DEFAULT 1 CHECK (roster_version > 0),
    started_at timestamptz,
    published_bracket_id uuid,
    UNIQUE (tournament_id, name)
);

CREATE TABLE registrations (
    id uuid PRIMARY KEY,
    category_id uuid NOT NULL REFERENCES categories(id),
    athlete_id uuid NOT NULL,
    admitted boolean NOT NULL DEFAULT false,
    UNIQUE (category_id, athlete_id),
    UNIQUE (category_id, id)
);

CREATE TABLE bracket_versions (
    id uuid PRIMARY KEY,
    category_id uuid NOT NULL REFERENCES categories(id),
    version integer NOT NULL CHECK (version > 0),
    roster_version integer NOT NULL CHECK (roster_version > 0),
    approved_at timestamptz,
    approved_by uuid,
    published_at timestamptz,
    published_by uuid,
    UNIQUE (category_id, version),
    UNIQUE (category_id, id),
    CHECK ((approved_at IS NULL) = (approved_by IS NULL)),
    CHECK ((published_at IS NULL) = (published_by IS NULL)),
    CHECK (published_at IS NULL OR approved_at IS NOT NULL)
);

ALTER TABLE categories ADD CONSTRAINT current_bracket_in_category
    FOREIGN KEY (id, published_bracket_id) REFERENCES bracket_versions(category_id, id);

CREATE TABLE bracket_entries (
    bracket_id uuid NOT NULL,
    category_id uuid NOT NULL,
    registration_id uuid NOT NULL,
    position integer NOT NULL CHECK (position > 0),
    PRIMARY KEY (bracket_id, registration_id),
    UNIQUE (bracket_id, position),
    FOREIGN KEY (category_id, bracket_id) REFERENCES bracket_versions(category_id, id),
    FOREIGN KEY (category_id, registration_id) REFERENCES registrations(category_id, id)
);

CREATE TABLE audit_events (
    id uuid PRIMARY KEY,
    category_id uuid NOT NULL REFERENCES categories(id),
    bracket_id uuid NOT NULL,
    previous_bracket_id uuid,
    actor_id uuid NOT NULL,
    happened_at timestamptz NOT NULL,
    FOREIGN KEY (category_id, bracket_id) REFERENCES bracket_versions(category_id, id),
    FOREIGN KEY (category_id, previous_bracket_id) REFERENCES bracket_versions(category_id, id)
);

CREATE INDEX registrations_admitted ON registrations(category_id) WHERE admitted;
CREATE INDEX audit_events_category_time ON audit_events(category_id, happened_at);
