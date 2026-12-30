(* MODEL-1: the item state machine and the auto-merge decision.
   The safety property says auto-merge may be on only for a ready item whose
   spec and code diff are both two-way. Checked by TLC (see FORMAL-1). *)
---- MODULE FactoryState ----
EXTENDS Naturals

VARIABLES state, specTwoWay, codeTwoWay, autoMergeOn

Init ==
  /\ state = "queued"
  /\ specTwoWay = FALSE
  /\ codeTwoWay = FALSE
  /\ autoMergeOn = FALSE

SpecRun ==
  /\ state = "queued"
  /\ state' = "spec"
  /\ UNCHANGED <<specTwoWay, codeTwoWay, autoMergeOn>>

SpecDone(twoWay) ==
  /\ state = "spec"
  /\ specTwoWay' = twoWay
  /\ state' = "queued_for_build"
  /\ UNCHANGED <<codeTwoWay, autoMergeOn>>

BuildRun ==
  /\ state = "queued_for_build"
  /\ state' = "build"
  /\ UNCHANGED <<specTwoWay, codeTwoWay, autoMergeOn>>

GatesOk(twoWay) ==
  /\ state = "build"
  /\ codeTwoWay' = twoWay
  /\ state' = "ready"
  /\ UNCHANGED <<specTwoWay, autoMergeOn>>

(* The door: auto-merge turns on only when both the spec and the code diff
   are two-way. *)
ReadyUp ==
  /\ state = "ready"
  /\ autoMergeOn' = (specTwoWay /\ codeTwoWay)
  /\ UNCHANGED <<state, specTwoWay, codeTwoWay>>

Merge ==
  /\ state = "ready"
  /\ autoMergeOn
  /\ state' = "merged"
  /\ UNCHANGED <<specTwoWay, codeTwoWay, autoMergeOn>>

Next == SpecRun
     \/ \E tw \in {TRUE, FALSE} : SpecDone(tw)
     \/ BuildRun
     \/ \E tw \in {TRUE, FALSE} : GatesOk(tw)
     \/ ReadyUp
     \/ Merge

Spec == Init /\ [][Next]_<<state, specTwoWay, codeTwoWay, autoMergeOn>>

Safety ==
  /\ (autoMergeOn => state \in {"ready", "merged"})
  /\ (autoMergeOn => (specTwoWay /\ codeTwoWay))
  /\ (state = "merged" => autoMergeOn)

====
