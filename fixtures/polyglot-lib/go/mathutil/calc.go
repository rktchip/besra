package mathutil

// Stats summarizes a numeric slice without external I/O.
type Stats struct {
	Count int
	Sum   float64
	Max   float64
}

func ComputeStats(values []float64) Stats {
	out := Stats{}
	for _, v := range values {
		out.Count++
		out.Sum += v
		if out.Count == 1 || v > out.Max {
			out.Max = v
		}
	}
	return out
}
