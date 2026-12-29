// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/access/Ownable.sol";

contract Vault is Ownable {
    event Deposited(address indexed sender, uint256 amount);
    modifier nonZero(uint256 amount) {
        require(amount > 0, "zero");
        _;
    }

    function deposit() external payable nonZero(msg.value) {
        emit Deposited(msg.sender, msg.value);
    }
}
