#!/bin/sh
# Sobe o CRM da ShopCell (lê PORT e HOST do ambiente).
cd "$(dirname "$0")"
mkdir -p data
exec node src/server.js
