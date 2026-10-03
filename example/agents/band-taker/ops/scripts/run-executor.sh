#!/bin/bash
# Canonical launcher moved to run-executor2.sh (edge + stable/LST + GMX watch env).
# Paths are deployment-specific (ops box convention: /home/ubuntu/.ascon; see ops/README.md).
exec /home/ubuntu/.ascon/run-executor2.sh
