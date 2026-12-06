---- MODULE ActionQueue ----
EXTENDS Naturals, FiniteSets

CONSTANTS Tabs, Handles, MaxIds, MaxAttempts, MaxCloses, DoneOrder, AtomicEnqueue

VARIABLES queue, nextId, epc, enqH, seen, dpc, cur, lock, acts, records, closes

vars == <<queue, nextId, epc, enqH, seen, dpc, cur, lock, acts, records, closes>>

Ids == 1..MaxIds
NoTab == "none"
NoId == 0
States == {"pending", "failed", "done"}
Item == [handle : Handles, state : States, attempts : 0..MaxAttempts]
InFlight == {"act", "done1", "done2"}

PendingFor(h) == {i \in DOMAIN queue : queue[i].handle = h /\ queue[i].state = "pending"}
PendingHandles == {queue[i].handle : i \in {j \in DOMAIN queue : queue[j].state = "pending"}}

Put(q, id, it) == [i \in DOMAIN q \cup {id} |-> IF i = id THEN it ELSE q[i]]
Drop(q, id) == [i \in DOMAIN q \ {id} |-> q[i]]

TypeOK ==
  /\ DOMAIN queue \subseteq Ids
  /\ \A i \in DOMAIN queue : queue[i] \in Item
  /\ nextId \in 1..(MaxIds + 1)
  /\ epc \in [Tabs -> {"idle", "write"}]
  /\ dpc \in [Tabs -> {"idle", "pick", "act", "done1", "done2"}]
  /\ lock \in Tabs \cup {NoTab}
  /\ acts \in [Ids -> Nat]
  /\ records \in [Ids -> Nat]

Init ==
  /\ queue = [i \in {} |-> CHOOSE x \in Item : TRUE]
  /\ nextId = 1
  /\ epc = [t \in Tabs |-> "idle"]
  /\ enqH = [t \in Tabs |-> CHOOSE h \in Handles : TRUE]
  /\ seen = [t \in Tabs |-> {}]
  /\ dpc = [t \in Tabs |-> "idle"]
  /\ cur = [t \in Tabs |-> NoId]
  /\ lock = NoTab
  /\ acts = [i \in Ids |-> 0]
  /\ records = [i \in Ids |-> 0]
  /\ closes = 0

\* enqueue(): readQueueItems() builds the pending dedup set (action-queue.ts:123).
EnqRead(t, h) ==
  /\ epc[t] = "idle"
  /\ nextId <= MaxIds
  /\ enqH' = [enqH EXCEPT ![t] = h]
  /\ seen' = [seen EXCEPT ![t] = PendingHandles]
  /\ epc' = [epc EXCEPT ![t] = "write"]
  /\ UNCHANGED <<queue, nextId, dpc, cur, lock, acts, records, closes>>

\* enqueue(): storageSet(write) of the items not in the dedup set (action-queue.ts:150).
EnqWrite(t) ==
  /\ epc[t] = "write"
  /\ IF enqH[t] \in seen[t] \/ nextId > MaxIds
       THEN UNCHANGED <<queue, nextId>>
       ELSE /\ queue' = Put(queue, nextId, [handle |-> enqH[t], state |-> "pending", attempts |-> 0])
            /\ nextId' = nextId + 1
  /\ epc' = [epc EXCEPT ![t] = "idle"]
  /\ UNCHANGED <<enqH, seen, dpc, cur, lock, acts, records, closes>>

\* The fix variant: enqueue's read and write happen as one step across tabs.
EnqAtomic(t, h) ==
  /\ epc[t] = "idle"
  /\ nextId <= MaxIds
  /\ IF h \in PendingHandles
       THEN UNCHANGED <<queue, nextId>>
       ELSE /\ queue' = Put(queue, nextId, [handle |-> h, state |-> "pending", attempts |-> 0])
            /\ nextId' = nextId + 1
  /\ UNCHANGED <<epc, enqH, seen, dpc, cur, lock, acts, records, closes>>

\* Plan 011 "Who drains": one tab holds the xblocker-action-queue Web Lock.
Acquire(t) ==
  /\ dpc[t] = "idle"
  /\ lock = NoTab
  /\ lock' = t
  /\ dpc' = [dpc EXCEPT ![t] = "pick"]
  /\ UNCHANGED <<queue, nextId, epc, enqH, seen, cur, acts, records, closes>>

\* nextDue(): oldest pending item (action-queue.ts:157). Releases the lock when empty.
Pick(t) ==
  /\ dpc[t] = "pick"
  /\ LET due == {i \in DOMAIN queue : queue[i].state = "pending"}
     IN IF due = {}
          THEN /\ lock' = NoTab
               /\ dpc' = [dpc EXCEPT ![t] = "idle"]
               /\ cur' = [cur EXCEPT ![t] = NoId]
          ELSE /\ cur' = [cur EXCEPT ![t] = CHOOSE i \in due : \A j \in due : i <= j]
               /\ dpc' = [dpc EXCEPT ![t] = "act"]
               /\ UNCHANGED lock
  /\ UNCHANGED <<queue, nextId, epc, enqH, seen, acts, records, closes>>

\* The drainer's cleanup of items a crash left in state "done" (fix variant only).
Sweep(t) ==
  /\ DoneOrder = "atomic"
  /\ dpc[t] = "pick"
  /\ \E i \in DOMAIN queue :
       /\ queue[i].state = "done"
       /\ queue' = Drop(queue, i)
  /\ UNCHANGED <<nextId, epc, enqH, seen, dpc, cur, lock, acts, records, closes>>

\* The block/mute request to X succeeded (ADR-0004 act-then-confirm).
ActOk(t) ==
  /\ dpc[t] = "act"
  /\ acts' = [acts EXCEPT ![cur[t]] = @ + 1]
  /\ dpc' = [dpc EXCEPT ![t] = "done1"]
  /\ UNCHANGED <<queue, nextId, epc, enqH, seen, cur, lock, records, closes>>

\* markAttemptFailed(): backoff, or "failed" at MAX_QUEUE_ATTEMPTS (action-queue.ts:167).
ActErr(t) ==
  /\ dpc[t] = "act"
  /\ LET it == queue[cur[t]]
         n == it.attempts + 1
     IN queue' = [queue EXCEPT ![cur[t]] =
                    [it EXCEPT !.attempts = n,
                               !.state = IF n >= MaxAttempts THEN "failed" ELSE "pending"]]
  /\ dpc' = [dpc EXCEPT ![t] = "pick"]
  /\ UNCHANGED <<nextId, epc, enqH, seen, cur, lock, acts, records, closes>>

\* The two writes that finish an item: markDone() removes the key (action-queue.ts:162),
\* and the blocked store's record() writes the ledger. Plan 011 does not fix their order.
Done1(t) ==
  /\ dpc[t] = "done1"
  /\ CASE DoneOrder = "removeFirst" ->
            /\ queue' = Drop(queue, cur[t])
            /\ UNCHANGED records
       [] DoneOrder = "recordFirst" ->
            /\ records' = [records EXCEPT ![cur[t]] = @ + 1]
            /\ UNCHANGED queue
       [] DoneOrder = "atomic" ->
            /\ records' = [records EXCEPT ![cur[t]] = @ + 1]
            /\ queue' = [queue EXCEPT ![cur[t]].state = "done"]
  /\ dpc' = [dpc EXCEPT ![t] = "done2"]
  /\ UNCHANGED <<nextId, epc, enqH, seen, cur, lock, acts, closes>>

Done2(t) ==
  /\ dpc[t] = "done2"
  /\ CASE DoneOrder = "removeFirst" ->
            /\ records' = [records EXCEPT ![cur[t]] = @ + 1]
            /\ UNCHANGED queue
       [] DoneOrder \in {"recordFirst", "atomic"} ->
            /\ queue' = Drop(queue, cur[t])
            /\ UNCHANGED records
  /\ dpc' = [dpc EXCEPT ![t] = "pick"]
  /\ UNCHANGED <<nextId, epc, enqH, seen, cur, lock, acts, closes>>

\* The tab closes or reloads: its in-memory steps stop and the Web Lock is released.
Close(t) ==
  /\ closes < MaxCloses
  /\ closes' = closes + 1
  /\ epc' = [epc EXCEPT ![t] = "idle"]
  /\ dpc' = [dpc EXCEPT ![t] = "idle"]
  /\ cur' = [cur EXCEPT ![t] = NoId]
  /\ lock' = IF lock = t THEN NoTab ELSE lock
  /\ UNCHANGED <<queue, nextId, enqH, seen, acts, records>>

Next ==
  \E t \in Tabs :
    \/ \E h \in Handles : IF AtomicEnqueue THEN EnqAtomic(t, h) ELSE EnqRead(t, h)
    \/ EnqWrite(t)
    \/ Acquire(t) \/ Pick(t) \/ Sweep(t)
    \/ ActOk(t) \/ ActErr(t) \/ Done1(t) \/ Done2(t)
    \/ Close(t)

Spec == Init /\ [][Next]_vars

\* enqueue() promises one pending item per handle (the dedup set, action-queue.ts:124).
OnePendingPerHandle == \A h \in Handles : Cardinality(PendingFor(h)) <= 1

InFlightIds == {cur[t] : t \in {u \in Tabs : dpc[u] \in InFlight}}

\* An action X carried out reaches the ledger once its item is finished.
NoLostRecord ==
  \A i \in Ids :
    (acts[i] > 0 /\ i \notin InFlightIds /\ (i \notin DOMAIN queue \/ queue[i].state = "done"))
      => records[i] >= 1

\* One queue item is recorded in the ledger at most once.
NoDoubleRecord == \A i \in Ids : records[i] <= 1

\* One queue item is sent to X at most once.
ActedAtMostOnce == \A i \in Ids : acts[i] <= 1
====
