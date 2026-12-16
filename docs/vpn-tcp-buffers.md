# VPN TCP buffers: separate buffers, one shared send budget

A requestor reaches the services in a provider's VM through TCP
connections inside the VPN. On the requestor these connections end in a TCP
stack that runs inside yagna (smoltcp); in the VM they end in Linux. Every
connection to one provider travels through the same peer-to-peer connection
(golem-p2p, one QUIC connection per pair of nodes).

This document describes how memory is given to those TCP connections on the
requestor, and why it is done this way.

Status: 16 December 2026.

Each statement is one of three kinds. **Measured**: a figure from a run.
**Source**: read from the code. **Inferred**: explained from the code and
consistent with the runs, but not tested by a run of its own.

## The decision

| Part | Rule |
|---|---|
| Receive buffer | One per TCP connection, fixed size, not shared |
| Send buffer | One per TCP connection, fixed size, not shared |
| Send budget | One per provider, shared by all TCP connections to that provider |
| TCP library | The official smoltcp release, without changes of our own |

The buffers stay separate. Only the allowance to fill the send buffers is
shared.

## The three parts

### Receive buffer

It holds data that arrived from the VM until the application reads it.

* Each connection has its own. Its size is set when the connection is
  created and cannot change afterwards (source: smoltcp takes both buffers
  in `Socket::new`).
* Its free space is what TCP advertises to the VM as the window. When the
  application reads slowly the buffer fills, the window closes, and the VM
  stops sending on that connection.
* A slow reader therefore slows only its own connection. The other
  connections to the same provider keep their own windows.

### Send buffer

It holds data on its way to the VM until the VM acknowledges it.

* Each connection has its own, also fixed at creation.
* TCP must keep the data until it is acknowledged, because a lost packet is
  sent again from this buffer.
* When it is full the application waits. This is how back-pressure reaches
  the application that writes.

### Shared send budget

A limit kept by yagna's VPN code, outside the TCP library, on how many
bytes the connections to one provider may hold in their send buffers
together.

* With `n` active connections, each may hold `max(4 KiB, budget / n)`
  bytes. A connection is active while something is being written to it or
  its send buffer is not empty.
* A writer whose share is used waits. It is woken when an acknowledgement
  frees room, when another connection to the same provider ends, or after
  250 ms at the latest.
* The floor of 4 KiB means every connection makes progress, however many
  share the budget.
* Each connection's send buffer is as large as the whole budget, so one
  connection alone can use all of it.

Example with a budget of 512 KiB:

| Active connections to the provider | Each may hold |
|---:|---:|
| 1 | 512 KiB |
| 2 | 256 KiB |
| 3 | 171 KiB |
| 8 | 64 KiB |
| 200 | 4 KiB (the floor) |

When a connection finishes sending, the others' shares grow at once.

Source: `core/vpn/src/budget.rs` and `send_in_budget` in
`core/vpn/src/network.rs`, yagna's `golem-p2p` branch. The budget is read
from `YA_VPN_PEER_SEND_BUDGET` (bytes; default 512 KiB; 0 turns it off).

## Why this path

### 1. The TCP library stays as released

Everything above uses only what the library offers to any application: the
size of the buffers at creation, and the count of bytes in a send buffer.

* We do not maintain the library and have decided not to carry patches for
  it. An unchanged release can be replaced by the next one with a version
  bump, and fixes made by its authors arrive the same way.
* The measured defects of the old TCP version (smoltcp 0.8.1) are fixed on
  the receiving side in the official 0.14.0 release without any change of
  ours (see [network-stack-comparison.md](network-stack-comparison.md)).
  A design that needs a private patch would give that up.

### 2. The send side can be shared from outside; the receive side cannot

* **Send**: the application decides how much it puts into a send buffer.
  Holding back a write is all a shared budget needs, so it works with any
  TCP library (source).
* **Receive**: how much the VM may send is decided by the window, and
  smoltcp computes the window from the free space of the connection's own
  receive buffer. The release has no setting that lowers it (source:
  smoltcp 0.14.0 `src/socket/tcp.rs`, `scaled_window`; the window scale is
  fixed from the buffer's size in `Socket::new`). A pool shared by the
  receive side needs a change inside the library. We have such a change
  (about 180 lines) and chose not to depend on it.

### 3. Sharing the send side is what protects parallel connections

All connections to a provider share one path. Without a common limit, `n`
connections can put `n` full send buffers into flight at once, and the
burst grows with every connection the application opens.

* The old stack had no common limit: each connection had its own 128 KiB
  send buffer and nothing else. On a 100 Mbit/s line with a 36 ms round
  trip, five uploads got 9.24 MiB/s in total, ten got 5.55 and twenty got
  5.19, with pauses of 10 and 20 seconds (measured).
* Today's build has the budget. On the same line its uploads got 10.5 to
  10.6 MiB/s in total with 1, 2, 5, 10 and 20 connections (measured).
* The two builds also differ in the peer-to-peer transport, so the budget
  is not the only difference between these figures (inferred: the budget
  is what keeps the amount in flight constant as connections are added).

### 4. Equal shares without configuration

The application does not have to say how many connections it will open.
The share follows the number of connections that are sending right now: a
single transfer gets the whole budget, eight get an eighth each, and an
idle connection takes nothing from the others (source).

### 5. Memory is not the constraint at these sizes

A requestor that holds a hundred or more connections is a machine with
tens of gigabytes of memory. Buffers of 512 KiB to 8 MiB each (1 to 16 MiB
per connection for both) stay small against that:

| Each buffer | Per connection | 100 connections | 300 connections |
|---:|---:|---:|---:|
| 512 KiB | 1 MiB | 100 MiB | 300 MiB |
| 1 MiB | 2 MiB | 200 MiB | 600 MiB |
| 2 MiB | 4 MiB | 400 MiB | 1.2 GiB |
| 4 MiB | 8 MiB | 800 MiB | 2.3 GiB |
| 8 MiB | 16 MiB | 1.6 GiB | 4.7 GiB |

These are the buffers alone, computed from their sizes. Measured, an idle
connection holds its two buffers plus 22 to 30 KiB. The peer-to-peer
connection to a provider holds about 0.13 MiB while idle, and 0.7 to
2.5 MiB after a large transfer until it closes (see the measurement
below).

So the saving a truly shared pool would bring is real but small, and it
does not pay for a private change to the TCP library.

### 6. It is simple and already in use

The budget is about 300 lines in one file, tests included, and it has been
in yagna's `golem-p2p` branch since 12 December 2026. The receive and send
paths of the TCP library are untouched.

## What this path does not do

* **Reserved memory still grows with every connection.** Each connection
  reserves both buffers in full when it is created. The budget limits what
  is waiting to be sent, not what is reserved.
* **Received data is not limited across connections.** If the application
  stops reading on many connections at once, each of them can fill its own
  receive buffer.
* **The budget is per provider, not for the whole requestor.** A hundred
  providers have a hundred budgets.
* **Sizes are fixed when a connection is created.** A connection cannot be
  given more or less memory later; a new setting applies to connections
  opened after it.

## Alternatives that were not chosen

| Alternative | Why not |
|---|---|
| One pool shared by both directions | The receive side needs a change inside the TCP library (reason 2) |
| Divide a fixed amount by the number of connections when each is created | The number is not known in advance, and a connection created early keeps its size |
| Smaller buffers for every connection | Lowers the top speed of every connection on long round trips, also when only one is in use |

## Measured: one connection, five buffer sizes, six round trips

To choose the sizes, one TCP connection at a time was measured with five
buffer sizes on a 100 Mbit/s line with round trips of 5 to 300 ms.

* The requestor ran the official smoltcp 0.14.0 release over golem-p2p;
  the VM end was Linux's TCP. Receive and send buffer had the same size in
  each run. With one connection, a send buffer of a given size is the same
  as a send budget of that size.
* Each run was a 30-second upload, then a 30-second download, with a small
  request every second beside them. The line carries at most 91.3 Mbit/s
  of payload (10.9 MiB/s; the comparison quoted above counts in MiB/s).
* One run per cell. A run with a pause longer than 2 seconds was repeated
  once, and the tables show the repeat. The repeats agreed with the first
  runs: uploads within 4 Mbit/s and the same pauses, except that on the
  5 ms line one size paused for 60 seconds in one run and 32 in the other.
* Raw results:
  [run 49787291935](https://github.com/golemfactory/golem-p2p/actions/runs/49787291935);
  method:
  [docs/memory-tuning.md](https://github.com/golemfactory/golem-p2p/blob/main/docs/memory-tuning.md).

### Downloads (VM to requestor), Mbit/s

| Each buffer | 5 ms | 20 ms | 36 ms | 90 ms | 150 ms | 300 ms |
|---:|---:|---:|---:|---:|---:|---:|
| 512 KiB | 89.4 | 89.9 | 88.9 | 46.0 | 27.4 | 13.6 |
| 1 MiB | 89.5 | 90.2 | 89.5 | 86.1 | 54.3 | 26.4 |
| 2 MiB | 89.5 | 90.2 | 89.9 | 87.3 | 85.9 | 50.5 |
| 4 MiB | 88.7 | 90.3 | 89.7 | 87.9 | 85.3 | 65.0 |
| 8 MiB | 88.1 | 90.2 | 89.8 | 87.8 | 84.8 | 67.4 |

No download paused for longer than 0.5 seconds.

### Uploads (requestor to VM), Mbit/s, with the longest pause where there was one

| Each buffer | 5 ms | 20 ms | 36 ms | 90 ms | 150 ms | 300 ms |
|---:|---:|---:|---:|---:|---:|---:|
| 512 KiB | 0.3 (32 s) | 82.7 (1.0 s) | 88.6 | 45.6 | 27.0 | 13.1 |
| 1 MiB | 0.5 (60 s) | 72.7 (2.0 s) | 75.8 (2.0 s) | 87.1 | 53.8 | 25.9 |
| 2 MiB | 0.7 (60 s) | 71.7 (2.0 s) | 73.5 (2.0 s) | 69.0 (1.1 s) | 85.6 | 51.1 |
| 4 MiB | 0.5 (32 s) | 79.2 (1.1 s) | 75.1 (2.0 s) | 71.2 (2.1 s) | 50.2 (1.2 s) | 81.2 |
| 8 MiB | 0.8 (60 s) | 77.2 (2.0 s) | 78.6 (2.1 s) | 73.7 (2.2 s) | 72.7 (2.3 s) | 66.7 (2.3 s) |

Cells without a pause had none longer than 0.12 seconds.

### Small requests beside the transfers

All 67 requests of every run were answered. The slowest answer was 1.7
seconds (8 MiB buffers, 300 ms round trip); with buffers up to 2 MiB it
was at most 0.73 seconds.

### Memory of the requestor

| | Measured |
|---|---|
| An idle TCP connection | its two buffers plus 22 to 30 KiB |
| The peer-to-peer connection to a provider, idle | 0.12 to 0.13 MiB |
| Extra during a download, beyond the buffers | 0.03 to 2.2 MiB |
| Extra during an upload, beyond the buffers | 0.5 to 4.7 MiB |
| Kept by the peer-to-peer connection after the transfers, until it closes | 0.7 to 2.5 MiB |

In this run the peer-to-peer connection's own send buffer and queue were
sized with the TCP buffers (up to 1 MiB and 256 KiB), which is part of the
extra during an upload.

### What the results say

* **The receive buffer sets the download speed on long round trips, and a
  large one does no harm.** A connection cannot receive more per round
  trip than its receive buffer holds: 512 KiB gives 46 Mbit/s at 90 ms and
  13.6 at 300 ms, 4 MiB gives 88 and 65. Downloads did not pause at any
  size (measured).
* **A send buffer much larger than the line holds in one round trip gains
  nothing and costs a pause.** The 100 Mbit/s line holds about 0.25 MB in
  a 20 ms round trip, 0.45 MB in 36 ms, 1.1 MB in 90 ms, 1.9 MB in 150 ms
  and 3.75 MB in 300 ms. On the lines of 20 ms and more, every upload
  whose send buffer was 1.9 times that figure or more had a pause of 1 to
  2.3 seconds and ended at 50 to 83 Mbit/s; every upload whose send buffer
  was up to 1.2 times that figure ran without a pause (measured; the
  figures for what the line holds are computed).
* **The two directions want different sizes, and the design allows that.**
  The receive buffer and the send budget are set separately. Today's
  values, 4 MiB to receive and a 512 KiB send budget, fit this picture:
  downloads close to the line's limit up to 150 ms, and no upload pause
  from 36 ms up, at the price of slower uploads on long round trips
  (inferred from the rows above; this exact pair was not a row of the
  run).
* **On the 5 ms line no tested size worked for uploads.** See the open
  problem below.

## Open problem: uploads on a very short round trip

On the 5 ms line every upload stalled, with all five sizes and in both
runs of each: 0.3 to 0.8 Mbit/s of a possible 91, with one pause of 32 or
60 seconds. Downloads on the same line were fine (88 to 90 Mbit/s), and so
were the small requests (measured).

* The smallest send buffer in this run, 512 KiB, is already eight times
  what that line holds in one round trip. Smaller ones were not part of
  this run.
* The pauses have the length of a retransmission timer that doubled
  several times (inferred). The cause has not been established yet.
* This concerns the sending side of the TCP library and the size of the
  send budget on short round trips. It does not depend on whether buffers
  are separate or shared.

Until it is understood, the results do not support using this
configuration for uploads between nodes that are a few milliseconds apart.


## Status

| | TCP library | Receive buffer | Send buffer | Send budget |
|---|---|---|---|---|
| Today's build (yagna's `golem-p2p` branch) | smoltcp 0.8.1 (`ya-smoltcp` 0.1.0) | 4 MiB | 512 KiB | 512 KiB per provider |
| Target | smoltcp 0.14.0, the official release | to be chosen from the measurement | as the budget | to be chosen from the measurement |

The design is the same for both rows. Moving the VPN to smoltcp 0.14.0 is
a separate step that has not been made yet, and the open problem above has
to be settled before it. Today's build was not part of this measurement.
