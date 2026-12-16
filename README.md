# Golem P2P network explorer

**[Open the interactive explorer](https://scx1332.github.io/ya-architecture-overview/)**

Follow a Yagna activity from a requestor app to a Linux guest, then see how a VPN frame reaches the same workload.

**[Download the interactive HTML](https://raw.githubusercontent.com/scx1332/ya-architecture-overview/main/index.html)** and open the saved file in a browser. GitHub may show the HTML as text. You can also clone this repository and open [index.html](index.html) directly. The SVG, scripts, styles and Inter font are embedded. Only the links to GitHub need internet access.

![Overview with a requestor app, peer clients, discovery server, provider agent, execution supervisor, runtime and guest](network-map.png)

## Explore the diagram

- Select **Direct** or **Relayed** to compare paths. These controls illustrate possible outcomes of peer resolution.
- Choose **Connect peers**, **Activity setup**, **VPN packet** or **Return path**. Step through with the arrow keys, select a progress mark or start playback.
- Select a component for an explanation and links to the implementation. Use **Sources** to browse the pinned files. Escape closes details, exits the expanded view or ends a walkthrough.
- Compare **VPN packet**, **Activity RPC** and **Results** under **Where TCP terminates**. Select either end of a TCP connection or inspect the layers inside a peer UDP datagram. Explore the six relay crates and their main dependencies below it.

## Which stack owns the connection?

The diagram assumes Linux hosts, the default [loopback API](https://github.com/golemfactory/yagna/blob/888d6c71f8f78f71cf91103bc93206f06a7e7ea1/core/serv/README.md#L15-L15) and a workload listening on an ordinary TCP socket inside the Linux guest.

| Traffic | TCP endpoints | What carries it |
| --- | --- | --- |
| Local API | App ↔ Yagna, both using host kernel TCP | HTTP or WebSocket over loopback on port 7465 |
| VPN workload | Requestor Yagna’s [ya-smoltcp](https://github.com/golemfactory/ya-relay/blob/c92a75b0cf062fcc9dbb3ea2a034d913e5fad8e5/crates/stack/Cargo.toml#L1-L21) ↔ guest kernel TCP | Ethernet frames inside one-way GSB pushes over peer UDP |
| Activity calls and VPN membership | [smoltcp](https://github.com/golemfactory/ya-relay/blob/3035e6e3b369082c6fe6df7bdd83874999d712dc/crates/stack/Cargo.toml#L1-L38) in each relay client | Virtual IPv6/TCP over peer UDP, Messages port 1 |
| Batch results | smoltcp in each relay client | Separate virtual IPv6/TCP streams over peer UDP, Transfer port 2 |

Yagna [opens the VPN connection](https://github.com/golemfactory/yagna/blob/888d6c71f8f78f71cf91103bc93206f06a7e7ea1/core/vpn/src/network.rs#L418-L460) before it upgrades the local HTTP connection to WebSocket. A local ACK confirms receipt on the requestor host. Only the inner TCP acknowledgments track delivery to the guest kernel. Raw frames bypass the relay clients’ smoltcp stacks, even on a relayed route.

The relay clients [bind both virtual ports](https://github.com/golemfactory/ya-relay/blob/3035e6e3b369082c6fe6df7bdd83874999d712dc/client/src/transport/virtual_layer.rs#L88-L98) and maintain [separate connections per direction](https://github.com/golemfactory/ya-relay/blob/3035e6e3b369082c6fe6df7bdd83874999d712dc/client/src/transport/tcp_registry.rs#L20-L42). These ports exist inside the overlay. A capture on the physical interface sees UDP whether the peers connect directly or use a relay.

## Reading the paths

**Discovery and routing.** Each Yagna daemon embeds a relay client. It [resolves a relay address](https://github.com/golemfactory/yagna/blob/888d6c71f8f78f71cf91103bc93206f06a7e7ea1/core/net/src/hybrid/service.rs#L306-L333), [registers a UDP session](https://github.com/golemfactory/ya-relay/blob/3035e6e3b369082c6fe6df7bdd83874999d712dc/client/src/session.rs#L1209-L1236) and [looks up peers by NodeId](https://github.com/golemfactory/ya-relay/blob/3035e6e3b369082c6fe6df7bdd83874999d712dc/client/src/session.rs#L817-L851). The [resolver](https://github.com/golemfactory/ya-relay/blob/3035e6e3b369082c6fe6df7bdd83874999d712dc/client/src/session.rs#L1120-L1203) tries a direct connection, a reverse connection when eligible, then relay forwarding. A successful reverse connection still carries payloads directly. For a relayed route, the [server](https://github.com/golemfactory/ya-relay/blob/3035e6e3b369082c6fe6df7bdd83874999d712dc/server/src/server/forward.rs#L93-L155) looks up the destination slot, substitutes the receiving session ID and sender slot, and keeps the payload intact.

**Local service routing.** Each host has a Golem Service Bus (GSB). The [client](https://github.com/golemfactory/ya-service-bus/blob/c8e6b0fbb563d79625c298b2a0077b2e889617a2/src/local_router.rs#L562-L610) can deliver in process or use a router for another process. On Linux, the router defaults to a [Unix socket](https://github.com/golemfactory/ya-service-bus/blob/c8e6b0fbb563d79625c298b2a0077b2e889617a2/crates/proto/src/lib.rs#L174-L191). An [explicit GSB URL](https://github.com/golemfactory/yagna/blob/888d6c71f8f78f71cf91103bc93206f06a7e7ea1/core/serv/src/gsb_endpoint.rs#L48-L72) can select TCP instead. Yagna’s [ya-net bindings](https://github.com/golemfactory/yagna/blob/888d6c71f8f78f71cf91103bc93206f06a7e7ea1/core/net/src/hybrid/service.rs#L182-L238) bridge remote addresses onto peer transports. Both direct and relayed routes can carry all three [transport types](https://github.com/golemfactory/ya-relay/blob/3035e6e3b369082c6fe6df7bdd83874999d712dc/client/src/transport.rs#L184-L255).

| Example | GSB service or prefix | Transport inside peer UDP |
| --- | --- | --- |
| [Create an activity](https://github.com/golemfactory/yagna/blob/888d6c71f8f78f71cf91103bc93206f06a7e7ea1/core/activity/src/requestor/control.rs#L73-L109) | Provider’s `/public/activity` | Reliable · virtual TCP |
| [Execute a batch](https://github.com/golemfactory/yagna/blob/888d6c71f8f78f71cf91103bc93206f06a7e7ea1/core/activity/src/requestor/control.rs#L166-L196) | `/public/exeunit/{activity}` | Reliable · virtual TCP |
| [Fetch or stream results](https://github.com/golemfactory/yagna/blob/888d6c71f8f78f71cf91103bc93206f06a7e7ea1/core/activity/src/requestor/control.rs#L227-L260) | `/transfer/from/{src}/to/{dst}/exeunit/{activity}` | Transfer · separate virtual TCP channel |
| [Update VPN membership](https://github.com/golemfactory/yagna/blob/888d6c71f8f78f71cf91103bc93206f06a7e7ea1/core/vpn/src/network.rs#L352-L389) | `/net/{peer}/vpn/{net}` | Reliable · virtual TCP |
| [Push an Ethernet frame](https://github.com/golemfactory/yagna/blob/888d6c71f8f78f71cf91103bc93206f06a7e7ea1/core/vpn/src/network.rs#L757-L793) | `/udp/net/{peer}/vpn/{net}/raw` | Unreliable · one-way GSB push |

**Activity control.** The trace assumes an approved agreement. The [provider activity service](https://github.com/golemfactory/yagna/blob/888d6c71f8f78f71cf91103bc93206f06a7e7ea1/core/activity/src/provider/service.rs#L166-L218) records the activity and queues an event. The provider agent [polls events](https://github.com/golemfactory/yagna/blob/888d6c71f8f78f71cf91103bc93206f06a7e7ea1/agent/provider/src/execution/task_runner.rs#L732-L763) and [starts the exe-unit](https://github.com/golemfactory/yagna/blob/888d6c71f8f78f71cf91103bc93206f06a7e7ea1/agent/provider/src/execution/task_runner.rs#L513-L554). The supervisor handles subsequent commands. Its [runtime API](https://github.com/golemfactory/yagna/blob/888d6c71f8f78f71cf91103bc93206f06a7e7ea1/exe-unit/runtime-api/src/server/client.rs#L193-L219) uses framed stdio. The runtime controls the guest agent over [virtio-vsock](https://github.com/golemfactory/ya-runtime-vm/blob/583af00e3117834d28a52d6973b9eb12c172beaa/crates/runtime/src/vmrt.rs#L94-L163).

**Workload data.** The [TCP WebSocket](https://github.com/golemfactory/yagna/blob/888d6c71f8f78f71cf91103bc93206f06a7e7ea1/core/vpn/src/requestor.rs#L206-L233) connects app bytes to a userspace TCP socket. Ethernet frames carry that inner TCP flow over the VPN. The [exe-unit VPN actor](https://github.com/golemfactory/yagna/blob/888d6c71f8f78f71cf91103bc93206f06a7e7ea1/exe-unit/src/network/vpn.rs#L117-L158) hands frames to a second, host-local [UDP socket](https://github.com/golemfactory/ya-runtime-vm/blob/583af00e3117834d28a52d6973b9eb12c172beaa/crates/runtime/src/openvmm_adapter.rs#L414-L432) connected to the [virtio-net backend](https://github.com/golemfactory/ya-runtime-vm/blob/583af00e3117834d28a52d6973b9eb12c172beaa/crates/runtime/src/openvmm_adapter.rs#L121-L142). The [return bridge](https://github.com/golemfactory/yagna/blob/888d6c71f8f78f71cf91103bc93206f06a7e7ea1/exe-unit/src/network/vpn.rs#L161-L239) selects a peer using IPv4 or ARP information. The guest and the requestor’s VPN stack supply TCP reliability inside this path.

## Old and new network stack

[docs/network-stack-comparison.md](docs/network-stack-comparison.md) compares the stack shown here (ya-relay with smoltcp 0.8.1) with golem-p2p and smoltcp 0.14 on emulated internet lines: weaknesses of the old combination with their causes, measured figures for parallel VPN connections, and the trade-offs of the new one.

## VPN TCP buffers

[docs/vpn-tcp-buffers.md](docs/vpn-tcp-buffers.md) describes how memory is given to the VPN's TCP connections on the requestor (separate receive and send buffers per connection, one send budget shared per provider, the TCP library unchanged), the reasons for that choice, the sizes chosen (200 KiB to receive, a send budget of 400 KiB, for control traffic and moderate output), measurements of five buffer sizes and of 1 to 16 connections at once on nine emulated lines, and a stress case that shows where the TCP library's loss repair is weak.

## Source snapshots

| Source | Revision | Role |
| --- | --- | --- |
| Yagna 0.18.2 | [888d6c71](https://github.com/golemfactory/yagna/tree/888d6c71f8f78f71cf91103bc93206f06a7e7ea1) | Daemons, network bridge, VPN, agent and exe-unit |
| ya-relay | [3035e6e3](https://github.com/golemfactory/ya-relay/tree/3035e6e3b369082c6fe6df7bdd83874999d712dc) | Yagna’s client 0.8.0 pin, server 0.3.0 at the same revision and relay stack 0.5.1 with smoltcp 0.10 |
| ya-relay-stack 0.5.0 | [c92a75b0](https://github.com/golemfactory/ya-relay/blob/c92a75b0cf062fcc9dbb3ea2a034d913e5fad8e5/crates/stack/Cargo.toml#L1-L21) | Yagna’s separate VPN stack with ya-smoltcp |
| ya-service-bus 0.7.3 | [c8e6b0fb](https://github.com/golemfactory/ya-service-bus/tree/c8e6b0fbb563d79625c298b2a0077b2e889617a2) | GSB dispatcher and client |
| ya-runtime-vm 0.6.0 | [583af00e](https://github.com/golemfactory/ya-runtime-vm/tree/583af00e3117834d28a52d6973b9eb12c172beaa) | Embedded OpenVMM and Linux guest agent |

[Yagna’s lockfile](https://github.com/golemfactory/yagna/blob/888d6c71f8f78f71cf91103bc93206f06a7e7ea1/Cargo.lock#L10705-L10826) records both stack revisions. The diagram assumes [Yagna’s default encryption features](https://github.com/golemfactory/yagna/blob/888d6c71f8f78f71cf91103bc93206f06a7e7ea1/Cargo.toml#L10-L28). The separately inspected runtime has [its own SDK and API pins](https://github.com/golemfactory/ya-runtime-vm/blob/583af00e3117834d28a52d6973b9eb12c172beaa/Cargo.toml#L14-L17). The paths are source walkthroughs. No live network capture or end-to-end compatibility test of these builds was performed.

## Browser checks

The optional [smoke test](tests/smoke.cjs) uses Node and Playwright. With an existing Chromium executable, set `CHROME` to its path and skip the browser installation.

```sh
npm install --no-save --package-lock=false playwright-core@1.66.0
npx playwright-core install chromium
node tests/smoke.cjs
```

The test opens the file offline, walks both routes, checks the TCP endpoints and source panels, exercises playback and keyboard controls, and checks for overflow at phone, tablet and desktop widths. The embedded Inter font includes its SIL Open Font License in the HTML.
