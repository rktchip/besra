package com.minicrm.data

import androidx.room.Entity
import androidx.room.ForeignKey
import androidx.room.PrimaryKey

@Entity(tableName = "customers")
data class CustomerEntity(
    @PrimaryKey val id: Long,
    val company_name: String,
    val email: String,
    val tier: String,
    val created_at: String
)

@Entity(
    tableName = "deals",
    foreignKeys = [
        ForeignKey(
            entity = CustomerEntity::class,
            parentColumns = ["id"],
            childColumns = ["customer_id"],
            onDelete = ForeignKey.CASCADE
        )
    ]
)
data class DealEntity(
    @PrimaryKey val id: Long,
    val customer_id: Long,
    val title: String,
    val amount_cents: Long,
    val stage: String,
    val expected_close_date: String?,
    val owner_email: String,
    val created_at: String
)
