# Licensing

Codevibe Sign has two parts under two licences, and they are kept apart:

- **The libraries are open source**, under the Apache License 2.0.
- **The server and the web app are source-available**, under the Elastic License 2.0 (ELv2).
  You can read, change and self-host them for free, but ELv2 is not an open-source licence.

No Apache-2.0 package contains or depends on Elastic License 2.0 code, so `npm i codevibe-sign`
only ever installs Apache-2.0 code from this project.

<p align="center">
  <img src=".github/assets/licensing.png" alt="Two licences, kept apart: the libraries are Apache-2.0 open source and installing codevibe-sign only installs Apache-2.0 code; the server and web app are source-available under the Elastic License 2.0, with a commercial licence on request" width="100%">
</p>

| Part                                                                                                                                                          | Licence                                                                                            | Kind             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ---------------- |
| Libraries: `codevibe-sign`, `@codevibe_technology/sign-core`, `sign-pdf`, `sign-react`, `sign-client`, `sign-templates` and `sign-aadhaar`, plus the examples | [Apache-2.0](LICENSES/Apache-2.0.txt)                                                              | Open source      |
| Server and apps: `@codevibe_technology/sign-server`, `apps/server` (the Docker image) and the web app (`apps/web`); each carries its own `LICENSE` file       | [Elastic License 2.0](LICENSES/Elastic-2.0.txt) (SPDX `Elastic-2.0`), licensor Codevibe Technology | Source-available |
| Docs site (`apps/site`) and playground (`apps/playground`), both private and not published to npm                                                             | [Apache-2.0](LICENSE)                                                                              | Open source      |

## The libraries (Apache-2.0)

You can:

- Use them in any project, open or closed, commercial or not.
- Change them, and ship your changes under any licence you choose.
- Build and sell products, including hosted services, on top of them.

You must:

- Keep the licence and the [NOTICE](NOTICE) file with copies you distribute.
- Mark files you changed.

## The server and the web app (Elastic License 2.0)

You can, free of charge:

- Use, copy, change and self-host the server and the web app, including inside your company
  and for your own business, for example to send your own documents to your customers and
  partners for signature.
- Read every line of the source and build your own version from it.
- Call the server's API from your own product, open or closed. Talking to it over HTTP with
  `codevibe-sign` or `@codevibe_technology/sign-client` keeps your product under whatever
  licence you choose.
- Share copies, changed or not, as long as the licence terms go with them.

You cannot:

- Provide the server or the web app to third parties as a hosted or managed service that gives
  them access to a substantial set of its features. In plain words: you cannot run your own
  cloud version of Codevibe Sign, like sign.codevibe.in, and offer or sell it to others.
- Move, change, disable or get around any licence key functionality in the software, or remove
  features a licence key protects. Codevibe Sign has no licence key today.
- Remove or hide the licensing, copyright or other notices of the licensor.

You must also:

- Give anyone who gets a copy from you a copy of the licence terms.
- Add a prominent notice to copies you have changed, saying that you changed them.

The licence includes a patent licence, which ends if you or your company claim in writing that
the software infringes a patent. Read the [full licence](LICENSES/Elastic-2.0.txt); it is
short, and it is the text that counts. This summary is only a guide.

If your product would offer your own customers e-signature features that come from the server
or the web app, or you are not sure whether your use counts as a hosted service, write to
hello@codevibe.in before you build on it.

## What each install gives you

| You run                                                                                                               | You get                                                                                                                                         | Licence                                           |
| --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `npm i codevibe-sign`                                                                                                 | The API client, PDF tools, core rules, React components and the `codevibe-sign` command line (`verify`, `inspect`, `keygen`, `hash`, `api-key`) | Apache-2.0 only                                   |
| `npm i @codevibe_technology/sign-core` (or `sign-pdf`, `sign-client`, `sign-react`, `sign-templates`, `sign-aadhaar`) | That library                                                                                                                                    | Apache-2.0 only                                   |
| `npm i @codevibe_technology/sign-server` or `npx @codevibe_technology/sign-server start`                              | The HTTP API, the signing runtime and the `codevibe-sign-server` command                                                                        | Elastic License 2.0, with Apache-2.0 dependencies |
| The Docker image, or `deploy/`                                                                                        | The standalone service, or the whole web app                                                                                                    | Elastic License 2.0                               |

`codevibe-sign` does not re-export the server, has no `start` command and does not list
`@codevibe_technology/sign-server` among its dependencies. Self-hosting means the Docker image
or `npx @codevibe_technology/sign-server start`.

## Commercial licence

If the Elastic License 2.0 does not fit how you want to use the server or the web app, for
example to offer it to others as a hosted service, contact hello@codevibe.in about a commercial
licence. Codevibe Technology Private Limited can offer one because contributors sign a
[contributor licence agreement](CONTRIBUTING.md#contributor-licence-agreement).

## Earlier versions

Versions up to and including 0.1.2 of `@codevibe_technology/sign-server`, and the server image
and web app released with them, were published under the GNU AGPL-3.0-only licence. Anyone who
received those versions keeps them under that licence. The Elastic License 2.0 applies from
0.2.0 on. The libraries were Apache-2.0 then and stay Apache-2.0.

## Trademarks

The names and logos are covered separately by [TRADEMARKS.md](TRADEMARKS.md). Neither licence
grants rights to them.

---

<p align="center">
  <a href="https://codevibe.in?utm_source=github&utm_medium=readme&utm_campaign=codevibe-sign&utm_content=footer-logo">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/assets/codevibe-logo-light.png">
      <img src=".github/assets/codevibe-logo-dark.png" alt="Codevibe" height="28">
    </picture>
  </a>
</p>

<p align="center">
  Built and maintained by <a href="https://codevibe.in?utm_source=github&utm_medium=readme&utm_campaign=codevibe-sign&utm_content=built-by"><b>Codevibe</b></a>, a software development agency in Gurugram, India.<br>
  <a href="https://sign.codevibe.in?utm_source=github&utm_medium=readme&utm_campaign=codevibe-sign&utm_content=footer-links">Codevibe Sign</a> · <a href="https://sign.codevibe.in/docs?utm_source=github&utm_medium=readme&utm_campaign=codevibe-sign&utm_content=footer-links">Docs</a> · <a href="https://codevibe.in/tools/codevibe-sign?utm_source=github&utm_medium=readme&utm_campaign=codevibe-sign&utm_content=footer-links">Product page</a> · <a href="mailto:hello@codevibe.in">hello@codevibe.in</a>
</p>
