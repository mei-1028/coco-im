-- Coco-IM core schema. All timestamps are UTC instants; ordering uses BIGINT seq per conversation.
CREATE TABLE friend_requests (
    id UUID PRIMARY KEY,
    requester_id UUID NOT NULL REFERENCES users(id),
    addressee_id UUID NOT NULL REFERENCES users(id),
    status VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    responded_at TIMESTAMPTZ,
    CHECK (requester_id <> addressee_id)
);
CREATE UNIQUE INDEX friend_requests_one_pending
    ON friend_requests (LEAST(requester_id, addressee_id), GREATEST(requester_id, addressee_id))
    WHERE status = 'pending';
CREATE INDEX friend_requests_addressee ON friend_requests(addressee_id, status, created_at DESC);
CREATE INDEX friend_requests_requester ON friend_requests(requester_id, status, created_at DESC);

CREATE TABLE friendships (
    user_low_id UUID NOT NULL REFERENCES users(id),
    user_high_id UUID NOT NULL REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_low_id, user_high_id),
    CHECK (user_low_id < user_high_id)
);

CREATE TABLE conversations (
    id UUID PRIMARY KEY,
    kind VARCHAR(16) NOT NULL CHECK (kind IN ('direct','group')),
    name VARCHAR(60),
    direct_user_a UUID REFERENCES users(id),
    direct_user_b UUID REFERENCES users(id),
    last_seq BIGINT NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
    last_message_id UUID,
    last_message_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT conversations_kind_fields CHECK (
        (kind = 'direct' AND name IS NULL AND direct_user_a IS NOT NULL AND direct_user_b IS NOT NULL AND direct_user_a < direct_user_b)
        OR (kind = 'group' AND name IS NOT NULL AND direct_user_a IS NULL AND direct_user_b IS NULL AND char_length(btrim(name)) BETWEEN 1 AND 60)
    )
);
CREATE UNIQUE INDEX conversations_unique_direct ON conversations(direct_user_a, direct_user_b) WHERE kind = 'direct';
CREATE INDEX conversations_recent ON conversations(last_message_at DESC NULLS LAST, created_at DESC);

CREATE TABLE conversation_members (
    conversation_id UUID NOT NULL REFERENCES conversations(id),
    user_id UUID NOT NULL REFERENCES users(id),
    role VARCHAR(16) NOT NULL CHECK (role IN ('owner','member')),
    joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    joined_seq BIGINT NOT NULL DEFAULT 0 CHECK (joined_seq >= 0),
    last_read_seq BIGINT NOT NULL DEFAULT 0 CHECK (last_read_seq >= 0),
    left_at TIMESTAMPTZ,
    PRIMARY KEY (conversation_id, user_id)
);
CREATE UNIQUE INDEX conversation_members_one_owner ON conversation_members(conversation_id) WHERE role = 'owner' AND left_at IS NULL;
CREATE INDEX conversation_members_active ON conversation_members(user_id) WHERE left_at IS NULL;
CREATE INDEX conversation_members_conv_active ON conversation_members(conversation_id) WHERE left_at IS NULL;

CREATE TABLE messages (
    id UUID PRIMARY KEY,
    conversation_id UUID NOT NULL REFERENCES conversations(id),
    seq BIGINT NOT NULL CHECK (seq > 0),
    sender_id UUID NOT NULL REFERENCES users(id),
    client_msg_id UUID NOT NULL,
    kind VARCHAR(16) NOT NULL DEFAULT 'text' CHECK (kind = 'text'),
    content TEXT NOT NULL CHECK (octet_length(content) BETWEEN 1 AND 8192),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (conversation_id, seq),
    UNIQUE (sender_id, client_msg_id)
);
CREATE INDEX messages_conv_seq_desc ON messages(conversation_id, seq DESC);
ALTER TABLE conversations ADD CONSTRAINT conversations_last_message_fk FOREIGN KEY (last_message_id) REFERENCES messages(id);

CREATE TABLE outbox_events (
    id UUID PRIMARY KEY,
    aggregate_type VARCHAR(32) NOT NULL,
    aggregate_id UUID NOT NULL,
    event_type VARCHAR(64) NOT NULL,
    payload JSONB NOT NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','published')),
    attempts INT NOT NULL DEFAULT 0,
    available_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    published_at TIMESTAMPTZ,
    last_error VARCHAR(500),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (aggregate_type, aggregate_id, event_type)
);
CREATE INDEX outbox_events_pending ON outbox_events(available_at, created_at) WHERE status = 'pending';

CREATE TABLE processed_events (
    event_id UUID PRIMARY KEY,
    message_id UUID NOT NULL UNIQUE,
    event_type VARCHAR(64) NOT NULL,
    processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE message_projections (
    message_id UUID PRIMARY KEY REFERENCES messages(id),
    conversation_id UUID NOT NULL,
    seq BIGINT NOT NULL,
    sender_id UUID NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    processed_at TIMESTAMPTZ NOT NULL,
    UNIQUE (conversation_id, seq)
);
