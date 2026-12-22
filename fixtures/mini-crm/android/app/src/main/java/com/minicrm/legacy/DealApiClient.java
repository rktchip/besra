package com.minicrm.legacy;

import com.minicrm.data.DealDto;
import java.util.List;
import retrofit2.Call;
import retrofit2.http.Body;
import retrofit2.http.GET;
import retrofit2.http.POST;
import retrofit2.http.Path;

public interface DealApiClient {
    @GET("/api/deals")
    Call<List<DealDto>> listDeals();

    @GET("/api/deals/{id}")
    Call<DealDto> getDeal(@Path("id") long dealId);

    @POST("/api/deals")
    Call<DealDto> createDeal(@Body DealDto payload);
}
