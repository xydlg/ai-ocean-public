import {captureInventoryWithLease} from '../dashboard/platform.mjs';
import {browserWorkspaceReceiptPath} from './browser-workspaces.mjs';

// The parent owns the real account lease until every browser worker exits.
export function captureSeparateInventory(request,accountLease,{profileId,inventoryBindingProfileId,signal}) {
  const {company,accountId,anchor,statDate}=request;
  const workspaceReceiptPath=browserWorkspaceReceiptPath({company,accountId,role:'inventory'});
  return captureInventoryWithLease({accountId,anchor,statDate,signal,workspaceReceiptPath,inventoryBindingProfileId,
    readPartialDetails:true,roomInventory:true},accountLease,profileId);
}
