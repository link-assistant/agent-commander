#!/bin/sh
# Exercise the installed JS agent's real command parser and streaming loop
# without contacting an inference provider.
exec agent --dry-run "$@"
