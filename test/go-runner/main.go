// Runs the generated policy over a JSON batch for test/go-parity.test.ts.
package main

import (
	"encoding/json"
	"os"
	"parity/policy"
)

func main() {
	var batch []struct {
		NowUs   int64
		Subject policy.Input
	}
	in := json.NewDecoder(os.Stdin)
	in.DisallowUnknownFields()
	if err := in.Decode(&batch); err != nil {
		panic(err)
	}
	out := make([]policy.Decision, len(batch))
	for i, c := range batch {
		out[i] = policy.Decide(c.Subject, c.NowUs)
	}
	if err := json.NewEncoder(os.Stdout).Encode(out); err != nil {
		panic(err)
	}
}
