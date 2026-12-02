# Third-party licensing and notices

The [MIT License](../LICENSE) applies to the project-owned source, workflow definitions, and documentation. The copyright holder confirmed sole human authorship, use of ChatGPT and Codex, and no copied external project source apart from ordinary dependencies.

## Source release

The package ships source and dependency declarations. It excludes installed dependencies, built dashboard assets, runtime images, and test binaries. The dashboard lockfile records 69 entries under MIT (47), ISC (2), Apache-2.0 (6), MPL-2.0 (12), BSD-3-Clause (1), and 0BSD (1). Use the lockfile for exact versions and upstream package locations. Supabase, PostgreSQL, Telegram, and any optional model provider remain separate dependencies or services under their respective terms. [Supabase license](https://github.com/supabase/supabase/blob/master/LICENSE)

n8n is installed separately. Its distribution remains subject to its [own licensing terms](https://github.com/n8n-io/n8n/blob/master/LICENSE.md). Project workflow JSON is included under MIT.

## Lightning CSS and binary distribution

The 12 MPL-2.0 lockfile entries are Lightning CSS and its platform packages, used by the dashboard build tooling. The source package includes dependency metadata only. It ships no Lightning CSS source or binaries. If a future bundle or container redistributes Lightning CSS, preserve its license and notices, tell recipients how to obtain the corresponding MPL-covered source, and make that source available, including any modifications. MPL obligations apply to the covered files. Before distributing a built dashboard or runtime image, inventory the files actually shipped and include the applicable upstream notices for those files. [Lightning CSS source and license](https://github.com/parcel-bundler/lightningcss/blob/master/LICENSE) and [Mozilla MPL guidance](https://www.mozilla.org/en-US/MPL/2.0/FAQ/).
