(* MODEL-1 broken example: the same model, but ReadyUp enables auto-merge
   unconditionally. The Safety property fails, so a TLC run must reject this
   example. See FORMAL-1's broken-example rule. *)
---- MODULE FactoryStateBroken ----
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

(* Broken: the door check is removed, so auto-merge turns on for one-way
   work too. *)
ReadyUp ==
  /\ state = "ready"
  /\ autoMergeOn' = TRUE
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
