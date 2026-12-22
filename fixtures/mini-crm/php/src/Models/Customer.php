<?php

declare(strict_types=1);

namespace MiniCrm\Models;

class Customer
{
    protected string $table = 'customers';

    /** @var array<int, string> */
    protected array $fillable = [
        'company_name',
        'email',
        'tier',
    ];

    public int $id;
    public string $company_name;
    public string $email;
    public string $tier;

    public function deals(): mixed
    {
        return $this->hasMany(Deal::class, 'customer_id');
    }

    protected function hasMany(string $related, string $foreignKey): mixed
    {
        return [$related, $foreignKey];
    }
}
