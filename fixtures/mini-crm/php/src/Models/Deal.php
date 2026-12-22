<?php

declare(strict_types=1);

namespace MiniCrm\Models;

class Deal
{
    protected string $table = 'deals';

    /** @var array<int, string> */
    protected array $fillable = [
        'customer_id',
        'title',
        'amount_cents',
        'stage',
        'expected_close_date',
        'owner_email',
    ];

    public int $id;
    public int $customer_id;
    public string $title;
    public int $amount_cents;
    public string $stage;
    public ?string $expected_close_date = null;
    public string $owner_email;

    public function customer(): mixed
    {
        return $this->belongsTo(Customer::class, 'customer_id');
    }

    public function activities(): mixed
    {
        return $this->hasMany(DealActivity::class, 'deal_id');
    }

    protected function belongsTo(string $related, string $foreignKey): mixed
    {
        return [$related, $foreignKey];
    }

    protected function hasMany(string $related, string $foreignKey): mixed
    {
        return [$related, $foreignKey];
    }
}
