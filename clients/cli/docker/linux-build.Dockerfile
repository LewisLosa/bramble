# syntax=docker/dockerfile:1
#
# The command-line app's Linux build (scripts/build-cli.ts): the desktop's image
# (clients/desktop/docker/linux-build.Dockerfile), so the same glibc floor and the same dated Debian
# snapshot, plus rpmbuild for the .rpm, from that snapshot too. The desktop's own RPM is written by
# its bundler, so its image has no rpmbuild, and adding one there would change the desktop's build.

ARG BASE
FROM ${BASE}

RUN apt-get update && apt-get install -y --no-install-recommends rpm \
    && rm -rf /var/lib/apt/lists/*
