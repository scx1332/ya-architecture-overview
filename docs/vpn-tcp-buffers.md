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

The sizes chosen from the measurements below:

| Part | Size |
|---|---|
| Receive buffer | 200 KiB per connection |
| Send budget | 400 KiB per provider |
| Send buffer | 400 KiB per connection (the size of the budget) |

A connection reserves 600 KiB: about 59 MiB for 100 connections, 176 MiB
for 300.

The sizes fit what these connections are for: control traffic and
moderate streams of output, not heavy downloads. Small buffers keep many
connections to one provider responsive and cost little memory. Their
price is the speed of a single connection on a longer round trip, because
a connection moves at most one buffer per round trip: one download fills
a 100 Mbit/s line up to about 18 ms and runs at 45 Mbit/s at 36 ms, and
the uploads to a provider together fill it up to about 36 ms and run at
34 Mbit/s at 90 ms (measured, below).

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

The sizes chosen are below this range, at 0.6 MiB per connection.

These are the buffers alone, computed from their sizes. Measured, an idle
connection holds its two buffers plus 23 to 30 KiB. The peer-to-peer
connection to a provider holds about 0.13 MiB while idle, and 0.5 to
2.8 MiB after a large transfer until it closes (see the measurement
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
  receive buffer. Many downloads at once also let that much data wait on
  the way, which shows as pauses (see the measurement with 1 to 16
  connections).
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

## Measured: five buffer sizes on nine lines

To choose the sizes, one TCP connection at a time was measured with five
buffer sizes on nine emulated lines.

* The requestor ran the official smoltcp 0.14.0 release over golem-p2p,
  with smoltcp's own congestion control off (QUIC's Cubic decides what
  leaves); the VM end was Linux's TCP. Receive and send buffer had the
  same size in each run. With one connection, a send buffer of a given
  size is the same as a send budget of that size.
* Each run was a 30-second upload, then a 30-second download, with a small
  request every second beside them.
* Every line's bottleneck queue holds at least 1000 packets (1.5 MB), the
  default of a network card, so a short line delays a burst as a real
  device does. Seven lines are 100 Mbit/s with round trips of 0 to 300 ms
  (at most 91.3 Mbit/s of payload). Two stand for a poor wireless link:
  20 Mbit/s at 40 ms (at most 18.3), without loss and with 0.1 % random
  loss. The wireless figures are chosen, not taken from a real link.
* One run per cell. A run with a pause over 2 seconds or a request not
  answered in time was repeated once, and the tables show the repeat. The
  repeats gave the same picture, except on the wireless line with loss,
  where the pauses differed between the two runs.
* Raw results:
  [run 49862690320](https://github.com/golemfactory/golem-p2p/actions/runs/49862690320)
  and, for today's sizes,
  [run 49860510710](https://github.com/golemfactory/golem-p2p/actions/runs/49860510710);
  method:
  [docs/memory-tuning.md](https://github.com/golemfactory/golem-p2p/blob/main/docs/memory-tuning.md).

### Uploads (requestor to VM), Mbit/s, with the longest pause where there was one

| Each buffer | 0 ms | 5 ms | 20 ms | 36 ms | 90 ms | 150 ms | 300 ms | Wireless | Wireless, 0.1 % loss |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 512 KiB | 89.2 | 89.2 | 89.0 | 88.3 | 45.5 | 27.0 | 13.1 | 17.8 | 9.1 (1.0 s) |
| 1 MiB | 89.3 | 89.4 | 89.1 | 88.8 | 87.2 | 53.7 | 25.9 | 17.9 | 9.7 (1.5 s) |
| 2 MiB | 4.0 (16 s) | 83.4 (1.0 s) | 89.4 | 80.7 (1.0 s) | 87.5 | 85.8 | 51.0 | 13.9 (1.7 s) | 7.2 (2.5 s) |
| 4 MiB | 4.4 (60 s) | 84.6 (1.1 s) | 90.0 | 77.7 (1.1 s) | 56.0 (4.1 s) | 69.2 (2.2 s) | 81.2 | 14.5 (2.5 s) | 9.3 (3.4 s) |
| 8 MiB | 4.1 (60 s) | 83.7 (1.1 s) | 91.2 | 90.7 | 76.4 (2.2 s) | 71.4 (2.2 s) | 65.5 (2.3 s) | 15.9 (3.3 s) | 9.8 (4.4 s) |
| Today: 512 KiB send budget | 89.4 | 89.3 | 89.1 | 87.7 | 43.8 | 25.4 | 11.7 | 17.9 | 10.9 (1.1 s) |

Cells without a time had no pause over 0.3 seconds.

### Downloads (VM to requestor), Mbit/s

| Each buffer | 0 ms | 5 ms | 20 ms | 36 ms | 90 ms | 150 ms | 300 ms | Wireless | Wireless, 0.1 % loss |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 512 KiB | 89.9 | 89.7 | 89.4 | 88.7 | 46.0 | 27.4 | 13.9 | 18.1 | 10.7 |
| 1 MiB | 90.1 | 90.1 | 89.8 | 89.5 | 87.6 | 54.1 | 26.4 | 18.6 | 8.8 |
| 2 MiB | 89.9 | 91.0 | 90.3 | 89.7 | 87.6 | 85.9 | 50.7 | 18.2 | 9.6 |
| 4 MiB | 90.3 | 90.5 | 90.1 | 89.7 | 86.4 | 84.4 | 66.1 | 17.6 | 8.4 |
| 8 MiB | 88.9 | 90.3 | 90.1 | 89.7 | 87.8 | 84.7 | 62.2 | 17.2 | 6.0 (1.2 s) |
| Today: 4 MiB receive buffer | 90.4 | 90.0 | 90.1 | 89.9 | 85.7 | 85.0 | 58.5 | 18.3 | 10.0 |

No other download paused for longer than 0.65 seconds. Linux's own TCP
on the wireless line with loss carried 11.7 Mbit/s up and 12.2 down.

### Small requests beside the transfers

A request has to wait behind the transfer's data in the line's queue, so
its delay grows with the buffer size.

| Each buffer | Median answer on lines of 0 to 36 ms | Median on the wireless line | Requests not answered |
|---:|---:|---:|---|
| 512 KiB | 47 ms | 236 ms | none |
| 1 MiB | 94 ms | 471 ms | none |
| 2 MiB | up to 146 ms | 553 ms | none |
| 4 MiB | up to 141 ms | 551 ms | 2 of 67 on the wireless line, 4 of 67 with loss |
| 8 MiB | up to 150 ms | 610 ms | 2 of 67 on the wireless line, 4 of 67 with loss |

### Memory of the requestor

| | Measured |
|---|---|
| An idle TCP connection | its two buffers plus 23 to 30 KiB |
| The peer-to-peer connection to a provider, idle | 0.12 to 0.13 MiB |
| Kept by the peer-to-peer connection after the transfers, until it closes | 0.5 to 2.8 MiB |

### What the results say

* **512 KiB and 1 MiB work on every line.** No stall, no pause on any
  line without injected loss, every request answered (measured).
* **1 MiB doubles the speed on long round trips.** A connection cannot
  move more per round trip than its buffer holds: at 90 ms 512 KiB gives
  45 Mbit/s and 1 MiB gives 87; at 300 ms 13 and 26. The price is 2 MiB
  per connection instead of 1, and small requests beside a transfer that
  take about twice as long (measured).
* **A send buffer larger than the line's queue causes pauses.** From
  2 MiB up, the burst no longer fits the 1.5 MB queue of a short line:
  uploads stall at 0 ms and pause for a second or more elsewhere
  (measured). The cause is described in the next section.
* **A large receive buffer does not slow downloads on the lines without
  loss, and sets their speed on long round trips.** 4 MiB gives 66 Mbit/s
  at 300 ms where 1 MiB gives 26 (measured).
* **The two directions want different sizes, and the design allows
  that.** Today's pair, 4 MiB to receive with a 512 KiB send budget, ran
  clean on all nine lines. A send budget of 1 MiB with the same receive
  buffer would double uploads from 90 ms up (inferred from the rows
  above; that pair was not a row of the run).

With some loss the wireless line carries about 6 to 11 Mbit/s whatever
the size, where Linux's own TCP gets about 12, and uploads pause for 1 to
4.4 seconds. The 512 KiB upload paused for 4.1 seconds in its first run
and for 1.0 in the repeat, so one run does not rank the sizes there.

## Measured: the chosen sizes with 1 to 16 connections

The chosen sizes, 200 KiB to receive and a send budget of 400 KiB, were
measured with several connections to one provider at the same time: N
uploads together for 30 seconds, then N downloads together, with the
small request every second beside them. The lines and the rest of the
method are those of the measurement above. Figures are the connections
together, with the longest pause of any connection where it was 0.5
seconds or more. Downloads are the bytes over the time their delivery
took. Raw results:
[run 49884704781](https://github.com/golemfactory/golem-p2p/actions/runs/49884704781).

### Uploads, Mbit/s

| Connections | 0 ms | 5 ms | 20 ms | 36 ms | 90 ms | 150 ms | 300 ms | Wireless | Wireless, 0.1 % loss |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | 89.4 | 89.3 | 88.9 | 87.0 | 34.2 | 19.9 | 9.2 | 17.8 | 9.0 (1.0 s) |
| 2 | 89.3 | 89.2 | 88.9 | 87.2 | 34.9 | 20.2 | 9.3 | 17.8 | 8.7 (1.0 s) |
| 4 | 89.0 | 88.9 | 88.5 | 87.5 | 35.2 | 20.5 | 9.7 | 17.7 | 10.5 (1.1 s) |
| 8 | 88.8 | 88.6 | 88.2 | 87.2 | 35.4 | 20.8 | 9.9 | 17.6 | 10.4 (1.3 s) |
| 16 | 87.5 | 87.2 | 86.9 | 86.4 | 35.5 | 21.0 | 10.1 | 17.3 | 8.5 (2.3 s) |

### Downloads, Mbit/s

| Connections | 0 ms | 5 ms | 20 ms | 36 ms | 90 ms | 150 ms | 300 ms | Wireless | Wireless, 0.1 % loss |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | 89.3 | 89.3 | 78.8 | 44.6 | 17.9 | 10.7 | 5.3 | 17.8 | 9.3 |
| 2 | 89.3 | 89.3 | 89.1 | 88.3 | 35.5 | 21.3 | 10.5 | 17.8 | 8.8 |
| 4 | 89.3 | 89.3 | 89.2 | 88.9 | 70.6 | 42.3 | 20.9 | 17.8 | 9.9 (0.6 s) |
| 8 | 90.2 | 90.2 | 90.1 | 89.0 | 87.8 | 83.6 | 41.3 | 18.0 (0.7 s) | 11.5 (1.6 s) |
| 16 | 90.3 | 90.3 | 90.1 | 90.0 | 89.0 | 87.2 | 80.8 (0.5 s) | 18.0 (1.5 s) | 10.7 (3.2 s) |

### What the results say

* **Nothing stalled.** On the lines without loss no upload paused for
  0.5 seconds, and on the 100 Mbit/s lines up to 150 ms no download
  paused longer than 0.22 seconds with 8 connections or 0.34 with 16
  (measured).
* **The uploads' total is set by the budget, not by the number of
  connections.** It is the line's rate up to 36 ms, then about 35, 20 and
  10 Mbit/s at 90, 150 and 300 ms. The connections' rates are equal (16
  connections at 0 ms: 5.5 Mbit/s each), and no packet was lost on a line
  without injected loss (measured).
* **One download is limited by its window from about 18 ms**: 79 Mbit/s
  at 20 ms, 45 at 36 ms, 18 at 90 ms, 5 at 300 ms. Connections add their
  windows: two fill the line up to 36 ms, eight up to 90 ms, sixteen up
  to 150 ms (measured).
* **Parallel downloads arrive in turns, and here the turns are short.**
  The receive side is not shared: every connection advertises its own
  200 KiB, the VM fills all of them, and the data waits on the way. Each
  connection then receives a burst and waits for the others, about N
  receive buffers at the line's rate: 0.14 seconds for 8 connections and
  0.29 for 16 at 100 Mbit/s (measured pauses: 0.13 to 0.22 and 0.29 to
  0.34 seconds). With 16 downloads a connection got 4.7 to 7.2 Mbit/s.
* **Small requests stay quick.** Every request was answered on every
  100 Mbit/s line. Beside the transfers the median was 19 to 38 ms on
  round trips up to 36 ms. The slowest with 16 connections took 0.29
  seconds on round trips up to 36 ms, 0.92 at 90 ms and 1.3 at 300 ms
  (measured).
* **A slow line makes the turns longer.** At 20 Mbit/s the same rule
  gives 0.7 seconds for 8 downloads and 1.5 for 16; with 16, 3 of 67
  requests were not answered in time (measured).
* **Loss is the weak spot at every size.** On the wireless line with
  0.1 % loss uploads paused for 1.0 to 2.3 seconds (the weakness
  described in the stress case below). With 16 connections there the
  downloads paused for about 3 seconds and 11 to 13 of 67 requests were
  not answered in time (two runs: 2.8 and 3.2 seconds, 13 and 11
  requests); with 8 connections, 2 of 67 (measured).
* At 300 ms with 8 uploads, a connection delivered its first byte 2.1
  seconds after it was opened, over the tool's 2-second limit, in the
  first run and in the repeat; it then ran without a pause (measured).

Memory, measured: an idle connection holds 623 KiB; at the peak of a
transfer 0.6 to 0.7 MiB each with eight or more connections, about 10 MiB
for 16. The peer-to-peer connection kept 0.6 to 0.7 MiB after the
transfers of one TCP connection and 4.0 to 4.5 MiB after those of 16,
until it closes.

### Against larger sizes

Two larger pairs were measured the same way (the next section). Receive
buffer and send budget, in Mbit/s unless a time is given:

| | 1 MiB and 1 MiB | 512 KiB and 1 MiB | 200 KiB and 400 KiB |
|---|---:|---:|---:|
| Reserved per connection | 2 MiB | 1.5 MiB | 0.6 MiB |
| One download at 36 ms | 88.8 | 88.8 | 44.6 |
| One download at 90 ms | 87.3 | 45.6 | 17.9 |
| One upload at 90 ms | 83.4 | 83.6 | 34.2 |
| Longest download pause, 16 connections, 100 Mbit/s up to 150 ms | 1.5 s | 0.8 s | 0.34 s |
| Slowest request, 16 connections, round trips up to 36 ms | 1.5 s | 0.75 s | 0.29 s |
| Longest download pause, 16 connections, wireless without loss | 3.6 s | 3.5 s | 1.5 s |

The smaller pair pauses less, answers requests sooner and reserves less
memory; the larger pairs carry more on one connection over a long round
trip. For control traffic and moderate output the first matters more.

## Measured: larger sizes with 1 to 16 connections

Before the choice, a larger pair was measured the same way: 512 KiB to
receive with a send budget of 1 MiB. Raw results:
[run 49875294885](https://github.com/golemfactory/golem-p2p/actions/runs/49875294885).

### Uploads, Mbit/s

| Connections | 0 ms | 5 ms | 20 ms | 36 ms | 90 ms | 150 ms | 300 ms | Wireless | Wireless, 0.1 % loss |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | 89.6 | 89.5 | 89.2 | 88.9 | 83.6 | 50.4 | 23.2 | 18.0 | 7.8 (1.5 s) |
| 2 | 89.4 | 89.3 | 89.1 | 88.7 | 85.0 | 51.2 | 23.4 | 18.0 | 8.3 (3.7 s) |
| 4 | 89.4 | 89.3 | 89.0 | 88.6 | 85.9 | 52.2 | 24.4 | 18.0 | 10.0 (1.6 s) |
| 8 | 89.3 | 88.9 | 88.8 | 88.3 | 86.3 | 52.9 | 25.0 | 17.9 | 12.2 (1.7 s) |
| 16 | 88.5 | 88.1 | 88.2 | 87.4 | 86.2 | 53.2 | 25.2 | 17.8 | 8.9 (3.5 s) |

### Downloads, Mbit/s

| Connections | 0 ms | 5 ms | 20 ms | 36 ms | 90 ms | 150 ms | 300 ms | Wireless | Wireless, 0.1 % loss |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | 89.3 | 89.3 | 89.1 | 88.8 | 45.6 | 27.2 | 13.3 | 17.8 | 9.9 |
| 2 | 89.3 | 89.3 | 89.1 | 89.0 | 87.7 | 53.8 | 25.5 | 17.8 | 9.1 |
| 4 | 90.2 | 90.2 | 90.1 | 89.9 | 88.1 | 86.4 | 51.8 | 17.9 (0.9 s) | 11.0 (0.8 s) |
| 8 | 90.2 | 90.3 | 90.2 | 90.0 | 89.0 | 88.1 | 83.3 | 18.0 (1.9 s) | 11.8 (3.1 s) |
| 16 | 90.3 (0.7 s) | 90.3 (0.7 s) | 90.2 (0.8 s) | 90.2 (0.8 s) | 89.1 (0.8 s) | 87.5 (0.8 s) | 85.4 (0.9 s) | 18.0 (3.5 s) | 10.7 (5.9 s) |

### What the results say

* **The send budget shares as designed.** The uploads' total is the same
  with 1 and with 16 connections, the connections' rates are equal (16
  connections at 0 ms: 5.5 Mbit/s each), and no packet was lost on a line
  without injected loss (measured).
* **Downloads keep the line's rate, and connections add their windows.**
  One connection is limited by its 512 KiB window beyond about 42 ms (46
  Mbit/s at 90 ms, 13 at 300 ms); two or more together fill the line on
  longer round trips (measured).
* **Parallel downloads arrive in turns, because the receive side is not
  shared.** Every connection advertises its own 512 KiB, the VM fills all
  of them, and the data waits on the way. Each connection then receives a
  burst and waits for the others: about N receive buffers at the line's
  rate, 0.4 seconds for 8 connections and 0.75 for 16 at 100 Mbit/s
  (measured: the pauses, and the round trip Linux in the VM saw, 0.7
  seconds with 16 connections on the line without delay). A small
  request's answer waits in the same queue; all were answered on the 100
  Mbit/s lines, the slowest in 0.75 seconds on round trips up to 150 ms
  and in 1.8 seconds at 300 ms.
* **A slow line makes those turns long.** At 20 Mbit/s the same rule gives
  1.9 seconds for 8 downloads and 3.5 for 16, and some requests were not
  answered in time (2 of 67 with 8, 7 of 67 with 16) (measured).
* **1 MiB to receive doubles the pauses.** The same measurement with
  receive buffers of 1 MiB
  ([run 49868791388](https://github.com/golemfactory/golem-p2p/actions/runs/49868791388))
  gave the same totals, twice the pauses (0.7 seconds with 8 downloads,
  1.5 with 16) and requests slower by as much. The price of 512 KiB is a
  single download at half the rate beyond about 42 ms.
* **Shares among downloads are uneven.** With 16 downloads a connection
  got 4 to 11 Mbit/s (measured). Linux in the VM divides the line here,
  not the requestor.
* At 300 ms with 8 and 16 uploads, some connections delivered their first
  byte 2.2 seconds after they were opened, over the tool's 2-second limit;
  they then ran without a pause (measured).

Memory, measured: an idle connection holds 1.52 MiB; at the peak of a
transfer 1.5 to 1.7 MiB each with eight or more connections, 24 to 27 MiB
for 16.

## A stress case: short lines that drop instead of queueing

The first measurements used lines whose queue was one round trip's worth
of data: 62.5 kB at 5 ms and two packets at 0 ms. Such a line drops a
burst at once. Devices rarely behave like that: a short path has a queue
that delays a burst, and loss comes with a longer round trip. The results
are kept here as a stress case, because they show what happens when a
burst is dropped.

| Line with a short queue | 512 KiB buffers, upload | Longest pause |
|---|---:|---:|
| 100 Mbit/s, 0 ms | 0.04 Mbit/s | 60 s |
| 100 Mbit/s, 5 ms | 0.3 Mbit/s | 32 s |
| 100 Mbit/s, 20 ms | 82.7 Mbit/s | 1.0 s |
| 100 Mbit/s, 36 ms and more | as on the lines above | none |

Downloads on the same lines were fine, and Linux's own TCP carried 95.6
Mbit/s on them (measured; runs
[49787291935](https://github.com/golemfactory/golem-p2p/actions/runs/49787291935)
and
[49796894623](https://github.com/golemfactory/golem-p2p/actions/runs/49796894623)).

**The cause.** smoltcp's sender cannot repair several lost packets at
once. It resends one packet after three duplicate acknowledgements, and
for anything more it waits for its retransmission timer, which is at
least 1 second and doubles each time it fires in a row (source: smoltcp
0.14.0 `src/socket/tcp.rs`). Linux resends all missing packets within a
round trip, which is why downloads are not affected. On a very short
round trip QUIC's Cubic adds to it: it counts the time spent waiting as
time to grow, so it lets each resent burst through too large, and the
timer keeps doubling (source: noq-proto 1.4.0 `src/congestion/cubic.rs`;
reproduced in a model, not confirmed by a run of its own).

**What was tried on those lines.**

* smoltcp's own congestion control (Cubic or Reno) ends the long stalls
  at 5 ms (about 55 Mbit/s with a 1-second pause), does not rescue 0 ms
  (0.3 Mbit/s), and makes uploads with buffers larger than the path much
  slower on long round trips (under 10 Mbit/s at 90 to 150 ms with 4 to
  8 MiB) (measured,
  [run 49833302996](https://github.com/golemfactory/golem-p2p/actions/runs/49833302996)).
* Pacing what is handed to QUIC, with the round trip taken as at least
  20 ms, removes the stall only by holding the upload near 5 Mbit/s
  (measured,
  [run 49858132040](https://github.com/golemfactory/golem-p2p/actions/runs/49858132040)).

Neither is used. The conclusion is a sizing rule instead: keep the send
budget within what the path and its queue hold, and the weakness is not
reached. The same weakness is what pauses the 2 MiB and larger uploads in
the table above, and what causes the 1-second pause on the line with
loss.

## Status

| | TCP library | Receive buffer | Send buffer | Send budget |
|---|---|---|---|---|
| Today's build (yagna's `golem-p2p` branch) | smoltcp 0.8.1 (`ya-smoltcp` 0.1.0) | 4 MiB | 512 KiB | 512 KiB per provider |
| Target | smoltcp 0.14.0, the official release | 200 KiB | 400 KiB (the budget's size) | 400 KiB per provider |

The design is the same for both rows. Moving the VPN to smoltcp 0.14.0 is
a separate step that has not been made yet. Today's build was not part of
this measurement: the rows marked "Today" are today's sizes on smoltcp
0.14.0.
