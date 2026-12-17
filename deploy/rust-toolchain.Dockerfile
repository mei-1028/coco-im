# Reproducible remote build/lint image. Cargo runs only inside this container on the server.
FROM rust:1.98.1-bookworm
RUN rustup component add rustfmt clippy
