// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";

/// @notice Bounded ERC-165 and ERC-721 reads for direct Polygon participation.
library DirectNftV311 {
    function readWord(address target, bytes memory input) internal view returns (bool ok, uint256 value) {
        assembly ("memory-safe") {
            ok := staticcall(50000, target, add(input, 0x20), mload(input), 0, 0x20)
            ok := and(ok, eq(returndatasize(), 0x20))
            value := mload(0)
        }
    }

    function supportsErc721(address collection) internal view returns (bool) {
        (bool ok, uint256 value) = readWord(
            collection,
            abi.encodeCall(IERC165.supportsInterface, (type(IERC721).interfaceId))
        );
        return ok && value == 1;
    }

    function ownerOf(address collection, uint256 tokenId) internal view returns (address) {
        (bool ok, uint256 value) = readWord(collection, abi.encodeCall(IERC721.ownerOf, (tokenId)));
        if (!ok || value >> 160 != 0) return address(0);
        return address(uint160(value));
    }
}
