<?php

declare(strict_types=1);

namespace MiniCrm\Models;

class DealActivity
{
    protected string $table = 'deal_activities';

    /** @var array<int, string> */
    protected array $fillable = [
        'deal_id',
        'activity_type',
        'notes',
        'occurred_at',
    ];

    public int $id;
    public int $deal_id;
    public string $activity_type;
    public string $notes;
    public string $occurred_at;

    public function deal(): mixed
    {
        return $this->belongsTo(Deal::class, 'deal_id');
    }

    public static function where(string $column, mixed $value): self
    {
        return new self();
    }

    /** @return array<int, self> */
    public function get(): array
    {
        return [];
    }

    protected function belongsTo(string $related, string $foreignKey): mixed
    {
        return [$related, $foreignKey];
    }
}
