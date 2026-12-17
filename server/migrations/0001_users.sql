CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY,
    username VARCHAR(24) NOT NULL UNIQUE,
    display_name VARCHAR(40) NOT NULL,
    password_hash TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT users_username_lower_format CHECK (
        username = lower(username) AND username ~ '^[a-z0-9_]{3,24}$'
    ),
    CONSTRAINT users_display_name_trimmed CHECK (
        display_name = btrim(display_name)
        AND char_length(display_name) BETWEEN 1 AND 40
    )
);
