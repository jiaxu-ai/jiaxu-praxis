// Runs the generated policy over a JSON batch for test/go-parity.test.ts.
package main

import (
	"encoding/json"
	"os"
	"parity/policy"
)

func main() {
	var batch []struct {
		NowUs     int64
		ClocksUs  []int64
		Subject   policy.Input
		Predicted *policy.Input
		Observed  *policy.Input
	}
	in := json.NewDecoder(os.Stdin)
	in.DisallowUnknownFields()
	if err := in.Decode(&batch); err != nil {
		panic(err)
	}
	type projected struct {
		Next           policy.Input
		Decision       policy.Decision
		Steps          []policy.StepOutcome   `json:",omitempty"`
		Reconciliation *policy.Reconciliation `json:",omitempty"`
	}
	out := make([]projected, len(batch))
	for i, c := range batch {
		if c.Predicted != nil && c.Observed != nil {
			r := policy.Reconcile(*c.Predicted, *c.Observed)
			out[i].Reconciliation = &r
		} else if c.ClocksUs != nil {
			baseline := c.Subject
			beforeJSON, err := json.Marshal(c.Subject)
			if err != nil {
				panic(err)
			}
			out[i].Steps = policy.Simulate(c.Subject, c.ClocksUs)
			afterJSON, err := json.Marshal(c.Subject)
			if err != nil {
				panic(err)
			}
			if c.Subject != baseline || string(beforeJSON) != string(afterJSON) {
				panic("baseline mutated")
			}
		} else {
			baseline := c.Subject
			beforeJSON, err := json.Marshal(c.Subject)
			if err != nil {
				panic(err)
			}
			out[i].Next, out[i].Decision = policy.Step(c.Subject, c.NowUs)
			afterJSON, err := json.Marshal(c.Subject)
			if err != nil {
				panic(err)
			}
			if c.Subject != baseline || string(beforeJSON) != string(afterJSON) {
				panic("baseline mutated")
			}
		}
	}
	if err := json.NewEncoder(os.Stdout).Encode(out); err != nil {
		panic(err)
	}
}
