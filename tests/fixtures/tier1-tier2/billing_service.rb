require 'json'
require_relative './stripe_client'

module Billing
  class InvoiceService < BaseService
    include Auditable

    def charge(amount_cents)
      StripeClient.post(amount_cents)
    end
  end
end
