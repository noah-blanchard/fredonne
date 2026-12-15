#!/bin/sh
# Compile le moteur Rust en WebAssembly et le copie dans public/wasm/.
set -e
cd "$(dirname "$0")/../engine"
cargo build --release --target wasm32-unknown-unknown
cp target/wasm32-unknown-unknown/release/fredonne_engine.wasm ../public/wasm/fredonne_engine.wasm
ls -l ../public/wasm/fredonne_engine.wasm
