import { createContext, useContext } from "react";
import { demoSource } from "./demo";
import type { DataSource } from "./types";

export const SourceCtx = createContext<DataSource>(demoSource);
export const useSource = () => useContext(SourceCtx);
