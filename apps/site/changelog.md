---
title: "Release notes and changelog"
description: "Release notes for every Codevibe Sign version and package: what changed in the app, the HTTP API, the npm packages and the Docker images, newest first."
---

# Changelog

<script setup>
import { GITHUB_URL } from './.vitepress/site';
</script>

All eight packages share one version number and are released together. Their APIs may change in
a minor release before 1.0. The notes below are the project's `CHANGELOG.md`; each package also
keeps its own, and every release is on <a :href="`${GITHUB_URL}/releases`">GitHub releases</a>.

How entries are written:

- For users of the package: what changed and what they need to do.
- Breaking changes say so in the first line and explain the migration.
- Security fixes are marked as such once the fix is released.
- Releases follow semantic versioning; before 1.0, breaking changes bump the minor version.

<!--@include: ../../CHANGELOG.md#releases-->
