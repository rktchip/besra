package mathutil

import "testing"

func TestComputeStats(t *testing.T) {
	s := ComputeStats([]float64{2, 4, 6})
	if s.Count != 3 || s.Max != 6 {
		t.Fatalf("unexpected stats: %+v", s)
	}
}
