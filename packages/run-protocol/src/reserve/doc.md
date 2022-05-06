# Reserve 

### addIssuer

```mermaid
sequenceDiagram

participant caller
participant addIssuer
participant ammPublicFacet
participant brandForKeyword
participant keywordForBrand
participant zcf


caller ->> addIssuer: addIssuer(inIssuer, inKeyword)
addIssuer ->> addIssuer: get brand from inIssuer
addIssuer ->> ammPublicFacet: get liquidity issuer for inIssuer
addIssuer ->> addIssuer: get liquidity brand from liquidity issuer
addIssuer ->> brandForKeyword: store inKeyword => [brand, inKeyword]
addIssuer ->> keywordForBrand: store liqudityIssuer => inKeyword
par do
addIssuer ->> zcf: Save Issuer: inIssuer, inKeyword
addIssuer ->> zcf: Save Issuer: liquidityIssuer,  keyword + "Liquidity"
end
```

### getKeywordForBrand

```mermaid
sequenceDiagram

participant caller
participant getKeywordForBrand
participant keywordForBrand


caller ->> getKeywordForBrand: getKeywordForBrand(inBrand)
getKeywordForBrand ->> keywordForBrand: check for inBrand membership
getKeywordForBrand ->> keywordForBrand: get for inBrand object
getKeywordForBrand ->> caller: return keyword
 
```


### collateralSeat

```mermaid
sequenceDiagram
participant caller 
participant getAllocations
participant collateralSeat

caller ->> getAllocations: getAllocations()
getAllocations ->> collateralSeat: getCurrentAllocation()
getAllocations ->> caller: return current allocations
```


### addCollateralHook + makeAddCollateralInvititation

```mermaid
sequenceDiagram

participant caller
participant makeAddCollateralInvititation
participant zoe
participant seat
participant addCollateralHook
participant collateralSeat
participant zcf

caller ->> makeAddCollateralInvititation: get invite
caller ->> zoe: with invite, offer with amountIn
zoe ->> seat: create seat
zoe ->> addCollateralHook: call addCollateralHook
addCollateralHook ->> seat: get proposal

addCollateralHook ->> addCollateralHook: get Keyword for amountIn brand
addCollateralHook ->> seat: decrementBy amountIn
addCollateralHook ->> collateralSeat: incrementBy collateralKeyword: amountIn
addCollateralHook ->> zcf: reallocate collateralSeat, seat
addCollateralHook ->> seat: seat.exit()
seat ->> zoe: added collateral to the reserve
zoe ->> caller: return status
```

### addLiquidityToAmmPool
```mermaid
sequenceDiagram

participant caller
participant addLiquidityToAmmPool
participant collateralSeat
participant runMint
participant runSeat
participant zcf
participant ammPublicFacet
participant liquidityInvite

caller ->> addLiquidityToAmmPool: addLiquidityToAmmPool(collateralAmount, runAmount)
addLiquidityToAmmPool ->> addLiquidityToAmmPool: get collateralKeyword from collateralAmount.brand
addLiquidityToAmmPool ->> collateralSeat: get current allocation for collateralKeyword
addLiquidityToAmmPool ->> addLiquidityToAmmPool: ensure  current allocation for collateralKeyword is >= collateralAmount


note right of addLiquidityToAmmPool: create the RUN
addLiquidityToAmmPool ->> runMint: mintGains of runAmount, and get runSeat
addLiquidityToAmmPool ->> runSeat: increment collateralKeyword: collateralAmount
addLiquidityToAmmPool ->> collateralSeat: decrement collateralKeyword: collateralAmount
addLiquidityToAmmPool ->> zcf: reallocate(runSeat, collateralSeat)

note right of addLiquidityToAmmPool: Add RUN and collateral to the AMM
addLiquidityToAmmPool ->> ammPublicFacet: get invite for makeAddLiquidityAtRateInvitation
addLiquidityToAmmPool ->> addLiquidityToAmmPool: create mapping, RUN = central, collateralKeyword: secondary
addLiquidityToAmmPool ->> addLiquidityToAmmPool: get liquidity brand for collateralKeyword
addLiquidityToAmmPool ->> addLiquidityToAmmPool: terms mapping, give Central: runAmount, Secondary collateralAmount, want liquidity
addLiquidityToAmmPool ->> zcf: offer


note right of addLiquidityToAmmPool: transfer from userSeat to LiquidityToken holdings
addLiquidityToAmmPool ->> runSeat: get liquidityAmount from seat's getCurrentAllocation
addLiquidityToAmmPool ->> runSeat: get liquidityKeyword by collateralKeywod + "Liquidity"

addLiquidityToAmmPool ->> runSeat: decrement by liquidityAmount.Liquidity
addLiquidityToAmmPool ->> collateralSeat: increment by liquidityKeyword: liquidityAmount.Liquidity
addLiquidityToAmmPool ->> zcf: reallocate(runSeat, collateralSeat)

```