local ReplicatedStorage = require("ReplicatedStorage/Items")

export type InventorySlot = { id: string, qty: number }

local Inventory = {}

function Inventory:addItem(id: string, qty: number)
  return qty
end

return Inventory
