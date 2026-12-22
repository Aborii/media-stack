# Caddy with the Cloudflare DNS plugin, which the stock image does not have,
# and Sablier's, which wakes sleeping apps (stacks/idler).
#
# A wildcard certificate can only be proven through DNS: Let's Encrypt asks for
# a TXT record under the domain, and the plugin writes it with the Cloudflare
# token. Nothing has to be reachable from the internet for that to work.
#
# Built here, not pulled: there is no official image with the plugin, and the
# community ones are one person's build of a program that holds the token.
# Rebuild to update:  docker compose build --pull && docker compose up -d
#
# The Sablier plugin is pinned to a commit on its main branch, not a release:
# 1.0.2, the newest, answers 200 when an app never starts (fixed in #61), and
# answers a Sablier that is down by itself, so Caddy's handle_errors never
# sees it and an app that is up is cut off too (#64).
# Go back to a release tag once 1.0.3 is out.
ARG CADDY_VERSION=2

FROM caddy:${CADDY_VERSION}-builder AS build
RUN xcaddy build \
    --with github.com/caddy-dns/cloudflare \
    --with github.com/sablierapp/sablier-caddy-plugin@032a3b3

FROM caddy:${CADDY_VERSION}-alpine
COPY --from=build /usr/bin/caddy /usr/bin/caddy
