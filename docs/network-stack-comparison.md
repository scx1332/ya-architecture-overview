# Old and new network stack compared

Yagna's networking has two parts that work together: a peer-to-peer
transport that carries packets between two nodes, and a TCP stack on top of
it that carries VPN connections to a provider's VM. This document compares
the old combination with the new one, on the same emulated internet lines.

| | Peer-to-peer transport | TCP for VPN connections |
|---|---|---|
| **Old** | ya-relay | smoltcp 0.8.1 (`ya-smoltcp` 0.1.0) |
| **Today's build** | golem-p2p | smoltcp 0.8.1 (`ya-smoltcp` 0.1.0), not yet replaced |
| **New** | golem-p2p | smoltcp 0.14 |

Status: 16 December 2026. The figures come from the measurement report in
the golem-p2p repository, which holds the method, every table and the
evidence for each cause:
[docs/ya-relay-comparison.md](https://github.com/golemfactory/golem-p2p/blob/main/docs/ya-relay-comparison.md).
Raw results:
[run 49730932711](https://github.com/golemfactory/golem-p2p/actions/runs/49730932711).

Each statement below is one of three kinds. **Measured**: a figure from the
runs. **Source**: read from the code of the library. **Inferred**: explained
from the code and consistent with the runs, but not tested by a run of its
own.

## Summary

* **The old combination uses a fraction of the line.** On a 100 Mbit/s
  line with a 36 ms round trip, one VPN upload gets 3.4 MiB/s and one
  download 2.0 MiB/s. The line can carry 11.9. The new combination gets
  10.6 in both directions (measured).
* **With several connections at once the old combination stalls.** Five
  downloads together get 3.05 MiB/s, the slowest of them 0.019 MiB/s, and
  connections receive nothing for up to 11 seconds. Ten uploads get less
  in total than five, with pauses of 10 to 20 seconds. The new combination
  keeps the same total from 1 to 20 connections and shares it evenly
  (measured).
* **The causes are in the design and in the old TCP library version, not
  in tuning.** The old TCP has no congestion control and a fixed window,
  and it never tells the VM which packets arrived after a loss (source).
  A larger buffer makes it worse, not better (measured).
* **The gain grows with distance and line speed.** At a 150 ms round trip
  one upload gets 0.81 MiB/s on the old combination and 10.0 on the new
  one; on a 500 Mbit/s line 3.4 against about 50 (measured).
* **The old transport also costs more and connects fewer nodes directly.**
  It needs eight to ten times the CPU per byte (measured) and has no hole
  punching, so two nodes behind NAT always talk through a relay server
  (source).
* **Today's build is halfway.** It has the new transport but still the old
  TCP library on the VPN path, which holds its downloads back (6.5 MiB/s
  for one download where the new combination gets 10.6). Moving the VPN to
  smoltcp 0.14 is what completes the change.
* **Two trade-offs remain**, both described under
  [Trade-offs](#trade-offs-of-the-new-combination): on a line that loses
  packets at random the new combination behaves like one well-behaved TCP
  connection however many connections it carries, and a small request
  beside a large transfer waits longer because the transfer now fills the
  line.

## What was compared

**The setup.** Two nodes on an emulated line with a fixed rate, a fixed
round-trip time and a queue as a home router has. The requestor opens 1 to
20 TCP connections to the provider's VM inside one direct connection
between the two nodes, and sends (upload) or receives (download) as fast as
it can for 30 seconds. Every figure is the median of three runs. The lines:
20, 100 and 500 Mbit/s at 36 ms; 100 Mbit/s at 90 and 150 ms; 100 Mbit/s
with 0.1 % random packet loss.

**What is real and what is not.** The old side is the real ya-relay library
and the real TCP code of yagna's VPN with yagna's settings. The VM end is
Linux's own TCP behind a network interface set up as a real VM's is (the
same packet size). It is not the whole yagna program, not a whole VM and
not a real internet path. Each line was checked for the right rate, delay
and loss before its figures counted, and runs in which the test machine's
processor was the limit are marked and not used as rates.

**The three columns.**

| | Old | Today's build | New |
|---|---|---|---|
| Transport | ya-relay: one UDP socket, own packet format | golem-p2p: QUIC (iroh) | golem-p2p: QUIC (iroh) |
| VPN frames travel as | one UDP packet each, no pacing | a QUIC stream behind a queue of 1024 frames that drops when full | QUIC datagrams, with back-pressure into the TCP stack |
| VPN TCP in the requestor | smoltcp 0.8.1 | smoltcp 0.8.1 | smoltcp 0.14 |
| Send limit | 128 KiB per connection and round trip | 512 KiB per peer and round trip | what the path can carry, shared by all connections |
| Congestion control | none | QUIC's (Cubic) | QUIC's (Cubic) and TCP's (Cubic) |

The "new" column was measured with smoltcp 0.14.0 plus a small patch of
ours that repairs losses faster on the sending side. The decision is to
ship the unpatched release, and a run with exactly that is pending. The
download figures should not depend on the patch, because in a download the
requestor only receives (inferred); the upload figures may change a
little. This section and the tables will be updated when that run is in.

## Weaknesses of the old combination

### 1. One connection cannot use the line

The old TCP sends at most its send buffer, 128 KiB, per round trip, and
has no mechanism to send more when the line allows it (source). The rate of
one connection is therefore fixed by the distance between the nodes and
not by the line:

| Round trip | One upload, old | One upload, new | Line |
|---|---|---|---|
| 36 ms | 3.42 MiB/s | 10.6 | 100 Mbit/s (11.9 MiB/s) |
| 90 ms | 1.36 | 10.3 | 100 Mbit/s |
| 150 ms | 0.81 | 10.0 | 100 Mbit/s |
| 36 ms | 3.40 | about 50 | 500 Mbit/s (59.6 MiB/s) |

All measured. The same limit applies to yagna's file transfers between
nodes, which use the same kind of TCP inside ya-relay: 3.0 to 3.4 MiB/s at
36 ms, 1.3 at 90 ms and 0.8 at 150 ms on every line, against 11.3, 11.3
and 7 for a golem-p2p stream on the 100 Mbit/s line and 30 on the
500 Mbit/s line at 36 ms (measured).

Raising the buffer does not help. At 256 KiB the receiving socket already
drops packets and the rate falls; at 1 MiB and more it falls below 1 MiB/s
(measured).

### 2. Parallel uploads overrun the line and stall

Each connection sends its full window whatever the others do, because
nothing measures the line (source). As long as the windows together fit
the line and its queue, they add up. Beyond that the line drops packets by
the thousand, the old TCP resends everything from the first lost byte, and
a connection that gets no answer waits out timeouts of up to 10 seconds
(source and measured).

Uploads on 100 Mbit/s, 36 ms. Total MiB/s, then the slowest connection,
then the longest time any connection got nothing:

| Connections | Old | Today's build | New |
|---|---|---|---|
| 1 | 3.42 / 3.42 / 0.1 s | 10.5 / 10.5 / 0.1 s | 10.6 / 10.6 / 0.1 s |
| 2 | 6.84 / 3.42 / 0.1 s | 10.6 / 5.28 / 0.1 s | 10.6 / 5.32 / 0.1 s |
| 5 | 9.24 / 1.85 / 0.1 s | 10.6 / 2.11 / 0.1 s | 10.3 / 2.06 / 1.0 s |
| 10 | 5.55 / 0.11 / 10 s | 10.6 / 1.06 / 0.1 s | 10.3 / 1.03 / 1.1 s |
| 20 | 5.19 / 0.056 / 20 s | 10.5 / 0.53 / 0.1 s | 10.3 / 0.51 / 1.1 s |

The point at which the old combination breaks depends on the line: 5
connections on 20 Mbit/s (1.41 MiB/s in total, pauses of 10 s), 10 on
100 Mbit/s at 36 ms, 20 at 90 ms (measured). With 10 connections on
100 Mbit/s it resent about 280 MiB to deliver 167 (measured).

### 3. Downloads from a VM are slow, and stall with more than one

The old TCP library offers selective acknowledgements when it opens a
connection but never records that the other side agreed, so it never sends
them (source). The requestor opens every VPN connection, so every download
is affected. Linux in the VM then has no way to see which packets arrived
after a loss. It repairs each loss by waiting for a timeout, and the
timeout doubles each time: 0.6, 1.2, 2.3, 4.6, 9.2 seconds (measured). In
147 of 150 download runs with this library version Linux never used its
fast loss repair; with smoltcp 0.14 it used it throughout (measured).

Downloads on 100 Mbit/s, 36 ms. Total MiB/s / slowest connection /
longest pause:

| Connections | Old | Today's build | New |
|---|---|---|---|
| 1 | 2.04 / 2.04 / 4.6 s | 6.51 / 6.51 / 0.8 s | 10.6 / 10.6 / 0.1 s |
| 2 | 1.89 / 0.023 / 11 s | 6.95 / 3.43 / 0.8 s | 10.6 / 5.00 / 0.1 s |
| 5 | 3.05 / 0.019 / 11 s | 9.49 / 1.00 / 1.5 s | 10.7 / 1.94 / 0.2 s |
| 10 | 5.38 / 0.18 / 9.2 s | 10.3 / 0.25 / 1.6 s | 10.7 / 1.04 / 0.2 s |
| 20 | 6.05 / 0.054 / 9.2 s | 10.5 / 0.18 / 3.0 s | 10.7 / 0.51 / 0.2 s |

The old total grows with the number of connections only because more of
them are trying at once; each one spends most of its time waiting.

On longer paths it is worse. At 90 and 150 ms one download through the old
combination delivered data for its first seconds and then nothing for up
to 27 of the 30 seconds: 0.45 and 0.61 MiB/s over the run, against 10.3
and 9.8 for the new combination (measured). The same library version has
three further defects in its receiving code, all fixed in later releases;
one of them refuses the very packet that would fill the gap once 32 pieces
of data are waiting out of order (source, reproduced in a simulation; that
it is the cause of the silence at 90 and 150 ms is inferred).

Today's build has the same library version on this path and so the same
defect. It does better than the old combination because QUIC keeps the
line full between Linux's timeouts, but one download still gets 6.5 MiB/s
and not 10.6.

### 4. Other lines: the same picture with five connections

Five connections at once. Total MiB/s / slowest connection / longest pause.
All measured, without packet loss.

Uploads:

| Line | Old | Today's build | New |
|---|---|---|---|
| 20 Mbit/s, 36 ms | 1.41 / 0.15 / 10 s | 2.17 / 0.43 / 0.1 s | 2.13 / 0.41 / 1.1 s |
| 100 Mbit/s, 36 ms | 9.24 / 1.85 / 0.1 s | 10.6 / 2.11 / 0.1 s | 10.3 / 2.06 / 1.0 s |
| 100 Mbit/s, 90 ms | 6.80 / 1.36 / 0.3 s | 5.36 / 1.07 / 0.2 s | 10.4 / 2.08 / 0.2 s |
| 100 Mbit/s, 150 ms | 4.07 / 0.81 / 0.5 s | 3.18 / 0.64 / 0.4 s | 10.2 / 2.03 / 0.3 s |
| 500 Mbit/s, 36 ms | 17.0 / 3.39 / 0.1 s | 13.4 / 2.69 / 0.1 s | 52.9 † / 10.3 / 0.1 s |

Downloads:

| Line | Old | Today's build | New |
|---|---|---|---|
| 20 Mbit/s, 36 ms | 0.98 / 0.13 / 9.2 s | 1.78 / 0.25 / 2.2 s | 2.14 / 0.42 / 0.2 s |
| 100 Mbit/s, 36 ms | 3.05 / 0.019 / 11 s | 9.49 / 1.00 / 1.5 s | 10.7 / 1.94 / 0.2 s |
| 100 Mbit/s, 90 ms | 2.43 / 0.035 / 29 s | 5.87 / 0.57 / 1.5 s | 10.5 / 1.34 / 0.4 s |
| 100 Mbit/s, 150 ms | 1.57 / 0.045 / 18 s | 4.40 / 0.39 / 1.6 s | 10.2 / 1.13 / 0.7 s |
| 500 Mbit/s, 36 ms | 37.8 / 2.23 / 3.1 s | 16.8 / 2.46 / 1.1 s | 53.1 † / 7.62 / 0.2 s |

† The test machine's processor was the limit, not the line; the figure is
a lower bound.

Two things stand out. In four rows the old combination is ahead of
today's build: today's build has a fixed send limit of 512 KiB per peer
and round trip, and at 500 Mbit/s the old library's weak loss repair
matters less because few packets are lost. In no row is it ahead of the
new combination, which has neither the limit nor the old TCP library.

### 5. No direct connection through NAT

ya-relay connects two nodes directly only if the relay server can reach
one of them unsolicited. There is no hole punching. Two nodes behind
ordinary home routers always send every packet through the relay server
(source). golem-p2p punches holes and falls back to a relay only when that
fails (source).

### 6. More processor time per byte, on one thread

With no line limit at all (both nodes on one machine), one ya-relay
connection carries 118 MiB/s and a golem-p2p stream 1110. Per GiB the old
library uses 7.6 s of processor time at the sender and 8.4 s at the
receiver, golem-p2p 0.91 and 0.86 (measured). The whole old stack runs on
one thread, and that thread is the limit (measured: 0.97 of a core).
Parallel VPN uploads in the same setting: 148 MiB/s with one connection
and 48 to 57 with five or more for the old combination, about 850 at
every count for golem-p2p (measured). These figures show processing cost,
not what a user sees on an internet line.

### 7. Requests wait behind each other

All service calls to a peer share one TCP connection in ya-relay, so a
large call delays the small ones beside it: 2.50 ms against 1.19 ms for
the answer (measured, no line limit). golem-p2p opens a QUIC stream per
request, and streams do not block each other (source).

### 8. Nothing slows a sender down when the receiver is slow

The old stack has no back-pressure on received data and queues without a
limit (source). With no line limit a VM that sends faster than the
requestor can process made the requestor's memory grow to between 0.6 and
2.3 GiB (measured). The datagram channel that carries VPN frames has no
pacing either: sent as fast as possible it loses 30 % of its messages at
the receiving socket (measured).

### 9. Weaker encryption setup

One session key per process for its whole life, so no forward secrecy
within it; packet headers and control packets unencrypted; and an
unencrypted fallback when the peer offers no encryption (source).
golem-p2p uses QUIC with TLS 1.3 between the two endpoints, also through
relays, which see only encrypted packets (source).

## Benefits of the new combination

* **The line is used.** 82 to 90 % of the line's rate at 20 and
  100 Mbit/s, at every round trip from 36 to 150 ms, in both directions,
  with 1 to 20 connections (measured).
* **Connections share evenly.** With 20 downloads on 100 Mbit/s every
  connection gets 0.51 to 0.54 MiB/s. In the old combination the slowest
  gets 0.054 and the fastest 0.66 (measured).
* **No long pauses.** Without packet loss the longest pause of any
  connection was 1.3 s (at the start of uploads, see below) and otherwise
  under 1 s. In the old combination pauses of 9 to 29 s are the rule as
  soon as packets are lost (measured).
* **Linux's loss repair works.** With smoltcp 0.14 the VM recovered from
  losses by fast repair and never waited for a timeout on the
  100 Mbit/s line at 36 ms (measured). All four defects of the old library
  version described above are fixed in the 0.14 release (source).
* **One congestion controller sees all traffic to a peer** (source), so
  connections do not push each other off the line (measured: the even
  shares above).
* **Direct connections through NAT, encryption with forward secrecy,
  independent streams per request, and a tenth of the processor time per
  byte** (sections 5 to 9).
* **Maintained upstream code.** smoltcp 0.14 is the current release; 0.8.1
  is a fork of an old release whose known defects can only be removed
  by carrying patches (source).

## Trade-offs of the new combination

These are the points where the old combination measures better. Each
follows from a property that is a weakness elsewhere in this document.

**Random packet loss with many connections.** On a 100 Mbit/s line that
loses 0.1 % of packets at random (total MiB/s / longest pause):

| | Old | Today's build | New |
|---|---|---|---|
| Download, 1 connection | 1.19 / 2.2 s | 1.77 / 3.5 s | 1.30 / 0.1 s |
| Download, 5 connections | 3.24 / 11 s | 1.55 / 12 s | 1.41 / 0.9 s |
| Download, 20 connections | 6.52 / 9.2 s | 1.53 / 15 s | 1.58 / 3.0 s |
| Upload, 1 connection | 2.02 / 0.1 s | 1.55 / 0.1 s | 1.37 / 1.1 s |
| Upload, 5 connections | 2.32 / 20 s | 1.49 / 0.1 s | 1.33 / 1.5 s |
| Upload, 20 connections | 2.23 / 28 s | 1.64 / 0.2 s | 1.40 / 2.5 s |

One ordinary Linux TCP connection gets 1.8 to 2.0 MiB/s on this line
(measured). golem-p2p carries all connections to a peer in one QUIC
connection, which slows down at each loss as one TCP connection does, so
its total stays near that figure however many connections it carries. The
old combination's connections each react only to their own losses, or in
uploads not at all, which gives a higher total with many connections and
the long pauses shown beside it. Random loss of this kind is a stress
case; lines normally lose packets because a queue is full, which is the
case of all other tables here.

**A small request beside a large transfer.** On the 100 Mbit/s line a
request took 36 ms beside an old transfer and 62 ms beside a golem-p2p
one (measured). The old transfer uses a quarter of the line, so nothing
queues behind it; the new one fills the line.

**A pause at the start of parallel uploads.** When five or more uploads
start together, each waits out one timeout of one second in its first two
seconds. It costs about 3 % of the total over 30 seconds (measured; the
cause is inferred).

**Memory.** A node used 10 to 15 MiB with the old library and 20 to 26 MiB
with golem-p2p (measured). The difference of about 10 MiB is buffer sizing
and not design. golem-p2p's buffers were left at their defaults here. They
can be reduced, at the price of a lower top rate on long paths, since the
rate of a connection is limited by its buffer per round trip. This was not
measured.

**Smaller differences.** Through a relay, connecting takes 1 ms with
ya-relay and 5 to 6 ms with golem-p2p, and the relay server uses 8.7
against 10.2 s of processor time per GiB (measured, no line limit).

## What completes the change

1. **Move the VPN's TCP to smoltcp 0.14.** Today's build still has 0.8.1
   there. This is what lifts downloads from 6.5 to 10.6 MiB/s on the
   100 Mbit/s line and removes the pauses of 1 to 3 seconds.
2. **Carry VPN frames as datagrams with back-pressure, under a send limit
   that follows the path.** Today's fixed limit of 512 KiB per round trip
   caps uploads at 13.6 MiB/s on a 500 Mbit/s line, 5.4 at 90 ms and 3.2
   at 150 ms.

Both are in the "new" column of every table above.

## Limits of this comparison

* Emulated lines, not the internet: one bottleneck with a fixed rate and
  queue, no competing traffic, no changing conditions.
* Direct connections only. Paths through a relay server were measured
  without a line limit only.
* The libraries with yagna's settings, not the whole yagna program, and
  Linux's TCP behind a VM-like interface, not a whole VM.
* Runs of 30 seconds with data sent as fast as possible. Short requests
  and interactive traffic over the VPN were not measured.
* The "new" column awaits one run with the unpatched smoltcp 0.14 release
  (see [What was compared](#what-was-compared)).
