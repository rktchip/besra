<?php

declare(strict_types=1);

namespace MiniCrm\Services;

use MiniCrm\Models\Deal;
use MiniCrm\Models\DealActivity;

class DealService
{
    /**
     * Intentional N+1 loop_io fixture for Gate 3 verification.
     *
     * @param array<int, Deal> $deals
     * @return array<int, array<string, mixed>>
     */
    public function loadOpenDealSummaries(array $deals): array
    {
        $summaries = [];

        foreach ($deals as $deal) {
            $customer = $deal->customer()->first();
            $activities = DealActivity::where('deal_id', $deal->id)->get();

            $summaries[] = [
                'id' => $deal->id,
                'title' => $deal->title,
                'amount_cents' => $deal->amount_cents,
                'stage' => $deal->stage,
                'customer' => $customer,
                'activity_count' => count($activities),
            ];
        }

        return $summaries;
    }

    /**
     * Baseline scoring helper (>= 22 LOC) intentionally cloned in ForecastService.
     */
    public function calculateWeightedDealScore(
        int $amountCents,
        string $stage,
        int $activityCount,
        bool $isEnterprise
    ): int {
        $basePoints = 0;

        if ($amountCents >= 5000000) {
            $basePoints = 40;
        } elseif ($amountCents >= 1000000) {
            $basePoints = 25;
        } else {
            $basePoints = 10;
        }

        $stageBonus = match ($stage) {
            'negotiation' => 30,
            'proposal' => 20,
            'qualified' => 10,
            default => 0,
        };

        $engagementPoints = min($activityCount * 3, 20);
        $totalScore = $basePoints + $stageBonus + $engagementPoints;

        if ($isEnterprise) {
            $totalScore += 10;
        }

        if ($totalScore > 100) {
            return 100;
        }

        return $totalScore;
    }
}
