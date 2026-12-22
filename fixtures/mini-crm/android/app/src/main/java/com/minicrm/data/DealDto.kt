package com.minicrm.data

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query

data class DealDto(
    val id: Long,
    val customer_id: Long,
    val title: String,
    val amount_cents: Long,
    val stage: String,
    val expected_close_date: String?,
    val owner_email: String
)

@Dao
interface DealDao {
    @Query("SELECT * FROM deals WHERE customer_id = :customerId")
    suspend fun getDealsForCustomer(customerId: Long): List<DealEntity>

    @Query("SELECT * FROM deals WHERE id = :dealId LIMIT 1")
    suspend fun getDealById(dealId: Long): DealEntity?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertDeals(deals: List<DealEntity>)
}
