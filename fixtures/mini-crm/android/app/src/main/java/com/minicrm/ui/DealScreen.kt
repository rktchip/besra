package com.minicrm.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.minicrm.data.DealDto

@Composable
fun DealScreen(
    deals: List<DealDto>,
    onSelectDeal: (Long) -> Unit
) {
    LazyColumn {
        items(deals, key = { it.id }) { deal ->
            Column(
                modifier = Modifier
                    .clickable { onSelectDeal(deal.id) }
                    .padding(12.dp)
            ) {
                Text(text = deal.title)
                Text(text = "${deal.stage} - ${deal.amount_cents}")
            }
        }
    }
}
