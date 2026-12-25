/** Moved to `@sealant/sdk/host-vm` (`cidr.ts`), which a paired computer's host VM runtime shares. */
export {
  type Cidr,
  cidr,
  cidrContains,
  cidrsOverlap,
  formatCidr,
  type IpFamily,
  networkOf,
  parseCidr,
  sortCidrs,
  subtractCidrs,
} from "@sealant/sdk/host-vm/cidr";
