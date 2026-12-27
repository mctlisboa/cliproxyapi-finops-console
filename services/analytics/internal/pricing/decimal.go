package pricing

import (
	"fmt"
	"math"
	"math/big"
	"strings"
)

type RateKind string

const (
	RatePresent              RateKind = "present"
	RateFree                 RateKind = "free"
	RateAbsent               RateKind = "absent"
	RateDynamic              RateKind = "dynamic"
	RateInvalid              RateKind = "invalid"
	RateOverflow             RateKind = "overflow"
	RateUnsupportedPrecision RateKind = "unsupported_precision"
)

type ParsedRate struct {
	Kind              RateKind
	MicrosPer1M       int64
	ExactScaledRat    *big.Rat
	HasSubMicroTail   bool
	Raw               string
	ErrorDetail       string
}

var (
	pow10Cache = map[int]*big.Int{
		6:  big.NewInt(1_000_000),
		12: big.NewInt(1_000_000_000_000),
	}
	bigMaxInt64 = big.NewInt(math.MaxInt64)
	bigHalf     = big.NewRat(1, 2)
)

// ParseDecimalToMicrosPer1M parses a JSON decimal string or number token using exact
// arbitrary-precision rational arithmetic (zero binary floating point prior to conversion).
//
// Scale conventions:
//   - models.dev (USD per 1M tokens): scalePow10 = 6 (10^6)
//   - OpenRouter (USD per 1 token):   scalePow10 = 12 (10^12)
//
// Distinguishes absent/null, explicit free ("0"), negative dynamic sentinel ("-1"),
// overflow, invalid syntax, and sub-micro fractional precision.
func ParseDecimalToMicrosPer1M(raw string, scalePow10 int) ParsedRate {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.EqualFold(trimmed, "null") {
		return ParsedRate{Kind: RateAbsent, Raw: raw}
	}

	r, ok := new(big.Rat).SetString(trimmed)
	if !ok {
		return ParsedRate{
			Kind:        RateInvalid,
			Raw:         raw,
			ErrorDetail: fmt.Sprintf("unparseable decimal %q", trimmed),
		}
	}

	if r.Sign() < 0 {
		return ParsedRate{
			Kind:        RateDynamic,
			Raw:         raw,
			ErrorDetail: fmt.Sprintf("negative sentinel rate %q indicates dynamic or unavailable pricing", trimmed),
		}
	}
	if r.Sign() == 0 {
		return ParsedRate{
			Kind:           RateFree,
			MicrosPer1M:    0,
			ExactScaledRat: big.NewRat(0, 1),
			Raw:            raw,
		}
	}

	scale, ok := pow10Cache[scalePow10]
	if !ok {
		scale = new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(scalePow10)), nil)
	}
	scaled := new(big.Rat).Mul(r, new(big.Rat).SetInt(scale))

	// Check if scaled rate has fractional micro-USD tail (< 1 micro-USD per 1M tokens)
	hasSubMicro := !scaled.IsInt()

	// Half-up integer rounding at documented micro-USD/1M boundary
	roundedRat := new(big.Rat).Add(scaled, bigHalf)
	intVal := new(big.Int).Quo(roundedRat.Num(), roundedRat.Denom())
	if intVal.Cmp(bigMaxInt64) > 0 {
		return ParsedRate{
			Kind:        RateOverflow,
			Raw:         raw,
			ErrorDetail: fmt.Sprintf("scaled rate %q exceeds int64 micro-USD range", trimmed),
		}
	}

	return ParsedRate{
		Kind:            RatePresent,
		MicrosPer1M:     intVal.Int64(),
		ExactScaledRat:  scaled,
		HasSubMicroTail: hasSubMicro,
		Raw:             raw,
	}
}
