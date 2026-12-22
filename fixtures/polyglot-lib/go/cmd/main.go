package main

import (
	"fmt"
	"example.com/polyglotlib/mathutil"
)

func main() {
	stats := mathutil.ComputeStats([]float64{1, 3, 5})
	fmt.Println(stats.Sum)
}
