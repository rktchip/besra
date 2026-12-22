<?php

declare(strict_types=1);

namespace MiniCrm\Services;

use MiniCrm\Models\Deal;

class ForecastService
{
    /**
     * Intentional normalized AST clone of DealService::calculateWeightedDealScore
     * for Gate 3 function_clone verification.
     */
    public function computePipelineDealScore(
        int $valueCents,
        string $pipelineStage,
        int $touchCount,
        bool $vipAccount
    ): int {
        $initialScore = 0;

        if ($valueCents >= 5000000) {
            $initialScore = 40;
        } elseif ($valueCents >= 1000000) {
            $initialScore = 25;
        } else {
            $initialScore = 10;
        }

        $phaseBonus = match ($pipelineStage) {
            'negotiation' => 30,
            'proposal' => 20,
            'qualified' => 10,
            default => 0,
        };

        $activityScore = min($touchCount * 3, 20);
        $finalScore = $initialScore + $phaseBonus + $activityScore;

        if ($vipAccount) {
            $finalScore += 10;
        }

        if ($finalScore > 100) {
            return 100;
        }

        return $finalScore;
    }

    /**
     * @param array<int, Deal> $deals
     */
    public function sumPipelineAmount(array $deals): int
    {
        $total = 0;
        foreach ($deals as $deal) {
            $total += $deal->amount_cents;
        }
        return $total;
    }
}
